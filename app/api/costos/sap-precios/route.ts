import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { getAdminUser } from '@/lib/adminSession'
import { withSapSession, type SapPriceSnapshot } from '@/lib/sapServiceLayer'

export const maxDuration = 60

type RequestChange = {
    rowId?: string
    newPrice?: number
    expectedPrice?: number
}

type SourceRow = {
    id: string
    tipo_documento: string | null
    numero_documento: string | null
    cod_item: string | null
    descripcion_item: string | null
    precio: number | null
    precio_lista_precios: number | null
    numero_lista_precio: string | null
}

function adminDb() {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) throw new Error('Falta la configuración de Supabase para registrar la auditoría.')
    return createClient(url, key, { db: { schema: 'nexus' } })
}

function validateChanges(input: unknown): RequestChange[] {
    if (!Array.isArray(input) || input.length === 0) throw new Error('Selecciona al menos una fila.')
    if (input.length > 50) throw new Error('Puedes actualizar máximo 50 precios por operación.')
    const seen = new Set<string>()
    return input.map(value => {
        if (!value || typeof value !== 'object') throw new Error('La solicitud contiene una fila inválida.')
        const change = value as RequestChange
        if (!change.rowId || !/^[0-9a-f-]{36}$/i.test(change.rowId)) throw new Error('La solicitud contiene un identificador inválido.')
        if (seen.has(change.rowId)) throw new Error('La solicitud contiene filas duplicadas.')
        seen.add(change.rowId)
        return change
    })
}

function parsePriceList(value: string | null): number {
    const priceList = Number(value)
    if (!Number.isInteger(priceList) || priceList <= 0) throw new Error(`La lista de precios "${value || ''}" no es válida.`)
    return priceList
}

function proposedPrice(change: RequestChange, row: SourceRow): number {
    const price = change.newPrice ?? row.precio
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new Error(`El precio propuesto para ${row.cod_item || row.id} debe ser mayor que cero.`)
    }
    return price
}

function almostEqual(a: number, b: number): boolean {
    return Math.abs(a - b) <= 0.0001
}

async function loadRows(changes: RequestChange[]): Promise<Map<string, SourceRow>> {
    const db = adminDb()
    const { data, error } = await db.from('variacion_costos')
        .select('id,tipo_documento,numero_documento,cod_item,descripcion_item,precio,precio_lista_precios,numero_lista_precio')
        .in('id', changes.map(change => change.rowId!))
    if (error) throw new Error(`No fue posible consultar las filas seleccionadas: ${error.message}`)
    const rows = new Map((data as SourceRow[]).map(row => [row.id, row]))
    if (rows.size !== changes.length) throw new Error('Una o más filas seleccionadas ya no existen.')
    const sapTargets = new Set<string>()
    for (const row of rows.values()) {
        if (row.tipo_documento !== 'Orden de Compra' || !row.cod_item) {
            throw new Error('Solo se pueden actualizar precios desde una Orden de Compra con código de artículo.')
        }
        const priceList = parsePriceList(row.numero_lista_precio)
        const target = `${row.cod_item}\u0000${priceList}`
        if (sapTargets.has(target)) {
            throw new Error(`Seleccionaste más de una orden para el artículo ${row.cod_item} y la lista ${priceList}. Deja una sola propuesta para evitar precios contradictorios.`)
        }
        sapTargets.add(target)
    }
    return rows
}

function previewResult(row: SourceRow, sap: SapPriceSnapshot, newPrice: number) {
    return {
        rowId: row.id,
        documentNumber: row.numero_documento,
        itemCode: sap.itemCode,
        itemName: sap.itemName || row.descripcion_item,
        priceList: sap.priceList,
        currentPrice: sap.price,
        proposedPrice: newPrice,
        currency: sap.currency,
    }
}

export async function POST(request: Request) {
    const admin = await getAdminUser()
    if (!admin) return NextResponse.json({ error: 'Requiere sesión con rol ADMIN.' }, { status: 403 })

    try {
        const body = await request.json() as { action?: string; changes?: unknown }
        if (body.action !== 'preview' && body.action !== 'apply') {
            return NextResponse.json({ error: 'Acción no válida.' }, { status: 400 })
        }

        const changes = validateChanges(body.changes)
        if (body.action === 'apply' && changes.length !== 1) {
            return NextResponse.json({ error: 'Cada artículo requiere una aprobación individual.' }, { status: 400 })
        }
        const rows = await loadRows(changes)

        if (body.action === 'preview') {
            const results = await withSapSession(async sap => {
                const output = []
                for (const change of changes) {
                    const row = rows.get(change.rowId!)!
                    const snapshot = await sap.readPrice(row.cod_item!, parsePriceList(row.numero_lista_precio))
                    output.push(previewResult(row, snapshot, proposedPrice(change, row)))
                }
                return output
            })
            return NextResponse.json({ results })
        }

        const db = adminDb()
        const results = await withSapSession(async sap => {
            const output: Array<ReturnType<typeof previewResult> & { success: boolean; error?: string }> = []
            for (const change of changes) {
                const row = rows.get(change.rowId!)!
                const priceList = parsePriceList(row.numero_lista_precio)
                const newPrice = proposedPrice(change, row)
                let auditId: string | null = null
                let before: SapPriceSnapshot | null = null

                try {
                    before = await sap.readPrice(row.cod_item!, priceList)
                    if (typeof change.expectedPrice !== 'number' || !almostEqual(before.price, change.expectedPrice)) {
                        throw new Error(`El precio actual cambió en SAP de ${change.expectedPrice ?? '—'} a ${before.price}. Vuelve a revisar antes de confirmar.`)
                    }

                    const { data: audit, error: auditError } = await db.from('sap_price_change_audit').insert({
                        variacion_costos_id: row.id,
                        numero_documento: row.numero_documento,
                        item_code: row.cod_item,
                        price_list: priceList,
                        currency: before.currency,
                        old_price: before.price,
                        new_price: newPrice,
                        requested_by: admin.id,
                        requested_by_email: admin.email || null,
                        status: 'pending',
                    }).select('id').single()
                    if (auditError || !audit) throw new Error(`No se pudo iniciar la auditoría: ${auditError?.message || 'sin identificador'}`)
                    auditId = audit.id

                    const after = await sap.updatePrice(row.cod_item!, priceList, newPrice, before.currency)
                    if (!almostEqual(after.price, newPrice)) throw new Error(`SAP respondió correctamente, pero devolvió ${after.price} en lugar de ${newPrice}.`)

                    const { error: localError } = await db.from('variacion_costos').update({
                        precio_lista_precios: after.price,
                        estado: 'Finalizado',
                        sap_actualizado_en: new Date().toISOString(),
                        sap_actualizado_por: admin.id,
                    }).eq('id', row.id)
                    if (localError) throw new Error(`SAP fue actualizado, pero Nexus no pudo actualizar la fila local: ${localError.message}`)

                    await db.from('sap_price_change_audit').update({ status: 'success', completed_at: new Date().toISOString() }).eq('id', auditId)
                    output.push({ ...previewResult(row, after, newPrice), success: true })
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Error desconocido'
                    if (auditId) {
                        await db.from('sap_price_change_audit').update({ status: 'error', error_message: message, completed_at: new Date().toISOString() }).eq('id', auditId)
                    }
                    const fallback = before || {
                        itemCode: row.cod_item!, itemName: row.descripcion_item, priceList,
                        price: Number(row.precio_lista_precios || 0), currency: null,
                    }
                    output.push({ ...previewResult(row, fallback, newPrice), success: false, error: message })
                }
            }
            return output
        })

        return NextResponse.json({ results }, { status: results.some(result => !result.success) ? 207 : 200 })
    } catch (error) {
        console.error('[costos/sap-precios][POST]', error)
        const message = error instanceof Error ? error.message : 'No fue posible comunicarse con SAP.'
        return NextResponse.json({ error: message }, { status: 500 })
    }
}
