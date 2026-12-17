import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { IncomingHttpHeaders, RequestOptions } from 'node:http'
import type { TLSSocket } from 'node:tls'

type SapResponse<T> = {
    body: T
    headers: IncomingHttpHeaders
    status: number
}

type SapLogin = {
    SessionId?: string
}

type SapItemPrice = {
    PriceList: number
    Price: number
    Currency?: string | null
}

type SapItem = {
    ItemCode: string
    ItemName?: string | null
    ItemPrices?: SapItemPrice[]
}

export type SapPriceSnapshot = {
    itemCode: string
    itemName: string | null
    priceList: number
    price: number
    currency: string | null
}

function normalizeFingerprint(value: string | undefined): string | null {
    const normalized = value?.replace(/[^a-fA-F0-9]/g, '').toUpperCase() || ''
    if (!normalized) return null
    if (normalized.length !== 64) throw new Error('SAP_SL_CERT_SHA256 debe ser una huella SHA-256 de 64 caracteres hexadecimales.')
    return normalized
}

function getConfig() {
    const configuredUrl = process.env.SAP_BASE_URL?.trim().replace(/\/+$/, '')
    const companyDb = process.env.SAP_COMPANY_DB?.trim()
    const username = process.env.SAP_USERNAME?.trim()
    const password = process.env.SAP_PASSWORD

    if (!configuredUrl || !companyDb || !username || !password) {
        throw new Error('Faltan SAP_BASE_URL, SAP_COMPANY_DB, SAP_USERNAME o SAP_PASSWORD.')
    }

    const rawBaseUrl = configuredUrl.replace(/\/Login$/i, '')
    const apiBaseUrl = /\/b1s\/v\d+$/i.test(rawBaseUrl) ? rawBaseUrl : `${rawBaseUrl}/b1s/v1`
    const url = new URL(`${apiBaseUrl}/`)
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('SAP_BASE_URL debe usar http o https.')

    const certificateFingerprint = normalizeFingerprint(process.env.SAP_SL_CERT_SHA256)
    if (certificateFingerprint && url.protocol !== 'https:') {
        throw new Error('SAP_SL_CERT_SHA256 solo se puede usar con una URL HTTPS.')
    }

    return { apiBaseUrl, companyDb, username, password, certificateFingerprint }
}

function sapErrorMessage(payload: unknown, status: number): string {
    if (payload && typeof payload === 'object') {
        const error = (payload as { error?: { message?: string | { value?: string } } }).error
        const message = typeof error?.message === 'string' ? error.message : error?.message?.value
        if (message) return message
    }
    return `SAP Service Layer respondió HTTP ${status}.`
}

async function requestSap<T>(
    method: string,
    path: string,
    options: { body?: unknown; cookie?: string } = {}
): Promise<SapResponse<T>> {
    const config = getConfig()
    const url = new URL(path.replace(/^\//, ''), `${config.apiBaseUrl}/`)
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body)
    const requestOptions: RequestOptions & { rejectUnauthorized?: boolean } = {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
            ...(options.cookie ? { Cookie: options.cookie } : {}),
        },
    }

    if (url.protocol === 'https:' && config.certificateFingerprint) {
        // El Service Layer de pruebas suele usar un certificado interno. No confiamos
        // ciegamente en él: aceptamos la cadena interna únicamente si la huella coincide.
        requestOptions.rejectUnauthorized = false
    }

    return new Promise<SapResponse<T>>((resolve, reject) => {
        const requester = url.protocol === 'https:' ? httpsRequest : httpRequest
        const req = requester(requestOptions, res => {
            const chunks: Buffer[] = []
            res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                let body: unknown = null
                if (text) {
                    try { body = JSON.parse(text) } catch { body = text }
                }
                const status = res.statusCode || 500
                if (status < 200 || status >= 300) return reject(new Error(sapErrorMessage(body, status)))
                resolve({ body: body as T, headers: res.headers, status })
            })
        })

        if (url.protocol === 'https:' && config.certificateFingerprint) {
            req.on('socket', socket => {
                const tlsSocket = socket as TLSSocket
                tlsSocket.once('secureConnect', () => {
                    const actual = tlsSocket.getPeerCertificate().fingerprint256?.replace(/:/g, '').toUpperCase()
                    if (!actual || actual !== config.certificateFingerprint) {
                        tlsSocket.destroy(new Error('La huella del certificado de SAP no coincide con SAP_SL_CERT_SHA256.'))
                    }
                })
            })
        }

        req.setTimeout(30_000, () => req.destroy(new Error('SAP Service Layer no respondió dentro de 30 segundos.')))
        req.on('error', reject)
        if (payload) req.write(payload)
        req.end()
    })
}

function buildCookie(headers: IncomingHttpHeaders, sessionId?: string): string {
    const setCookies = headers['set-cookie'] || []
    const cookies = setCookies
        .map(cookie => cookie.split(';', 1)[0])
        .filter(cookie => cookie.startsWith('B1SESSION=') || cookie.startsWith('ROUTEID='))
    if (!cookies.some(cookie => cookie.startsWith('B1SESSION=')) && sessionId) cookies.unshift(`B1SESSION=${sessionId}`)
    if (!cookies.some(cookie => cookie.startsWith('B1SESSION='))) throw new Error('SAP inició sesión pero no devolvió B1SESSION.')
    return cookies.join('; ')
}

async function login(): Promise<string> {
    const config = getConfig()
    const response = await requestSap<SapLogin>('POST', 'Login', {
        body: { CompanyDB: config.companyDb, UserName: config.username, Password: config.password },
    })
    return buildCookie(response.headers, response.body?.SessionId)
}

function assertWriteCompany(): void {
    const config = getConfig()
    const allowedCompany = process.env.SAP_ESCRITURA_COMPANIA?.trim()
    if (!allowedCompany || allowedCompany !== config.companyDb) {
        throw new Error('Escritura bloqueada: SAP_ESCRITURA_COMPANIA no coincide exactamente con SAP_COMPANY_DB.')
    }
}

function itemPath(itemCode: string): string {
    const escaped = itemCode.replace(/'/g, "''")
    return `Items('${escaped}')`
}

async function readPrice(cookie: string, itemCode: string, priceList: number): Promise<SapPriceSnapshot> {
    const response = await requestSap<SapItem>('GET', `${itemPath(itemCode)}?$select=ItemCode,ItemName,ItemPrices`, { cookie })
    const price = response.body.ItemPrices?.find(entry => Number(entry.PriceList) === priceList)
    if (!price) throw new Error(`El artículo ${itemCode} no tiene la lista de precios ${priceList} en SAP.`)
    return {
        itemCode: response.body.ItemCode,
        itemName: response.body.ItemName || null,
        priceList,
        price: Number(price.Price),
        currency: price.Currency || null,
    }
}

export async function withSapSession<T>(operation: (session: SapPriceSession) => Promise<T>): Promise<T> {
    const cookie = await login()
    const session = new SapPriceSession(cookie)
    try {
        return await operation(session)
    } finally {
        await requestSap<null>('POST', 'Logout', { cookie }).catch(() => undefined)
    }
}

export async function verifySapConnection(): Promise<void> {
    const cookie = await login()
    try {
        await requestSap<unknown>('GET', 'PriceLists?$select=PriceListNo&$top=1', { cookie })
    } finally {
        await requestSap<null>('POST', 'Logout', { cookie }).catch(() => undefined)
    }
}

export class SapPriceSession {
    private readonly cookie: string

    constructor(cookie: string) {
        this.cookie = cookie
    }

    readPrice(itemCode: string, priceList: number): Promise<SapPriceSnapshot> {
        return readPrice(this.cookie, itemCode, priceList)
    }

    async updatePrice(itemCode: string, priceList: number, price: number, currency?: string | null): Promise<SapPriceSnapshot> {
        assertWriteCompany()
        await requestSap<null>('PATCH', itemPath(itemCode), {
            cookie: this.cookie,
            body: {
                ItemPrices: [{ PriceList: priceList, Price: price, ...(currency ? { Currency: currency } : {}) }],
            },
        })
        return readPrice(this.cookie, itemCode, priceList)
    }
}
