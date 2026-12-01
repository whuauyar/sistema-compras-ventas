import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Loader2, Printer, X } from 'lucide-react'
import { api, mensajeError } from '@/lib/api'
import { useSesion } from '@/lib/sesion'
import { cn } from '@/lib/utils'

interface VentaDetalle {
  id: number
  numero_interno: string | null
  fecha: string
  cliente_tipo_doc: string
  cliente_num_doc: string
  cliente_razon_social: string
  cliente_direccion: string | null
  forma_pago: string
  moneda: string
  total: number
  total_descuentos: number
  vuelto: number
  estado: string
  items: Array<{ codigo: string; descripcion: string; unidad: string; cantidad: number; precio_unitario: number; subtotal: number }>
  pagos: Array<{ metodo: string; monto: number }>
  cuotas: Array<{ numero_cuota: number; fecha_vencimiento: string; monto: number }>
}

interface EmpresaDatos {
  ruc: string
  razon_social: string
  nombre_comercial: string | null
  direccion: string
  logo_url?: string | null
}

type FormatoNs = 'a4' | 'ticket-80' | 'ticket-58'
const FORMATOS: Array<{ valor: FormatoNs; corto: string; etiqueta: string }> = [
  { valor: 'a4', corto: 'A4', etiqueta: 'A4' },
  { valor: 'ticket-80', corto: '80', etiqueta: 'Ticket 80 mm' },
  { valor: 'ticket-58', corto: '58', etiqueta: 'Ticket 58 mm' },
]

const esc = (t: unknown) =>
  String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const dinero = (n: number, moneda: string) => `${moneda === 'USD' ? 'US$' : 'S/'} ${Number(n).toFixed(2)}`

/** HTML imprimible de la nota de salida (documento interno, sin validez tributaria). */
function htmlNotaSalida(v: VentaDetalle, e: EmpresaDatos, formato: FormatoNs) {
  const ticket = formato !== 'a4'
  const ancho = formato === 'ticket-58' ? '58mm' : formato === 'ticket-80' ? '80mm' : '210mm'
  const fecha = new Date(v.fecha).toLocaleString('es-PE', { timeZone: 'America/Lima' })
  const filas = v.items
    .map((i) =>
      ticket
        ? `<tr><td colspan="3">${esc(i.descripcion)}</td></tr><tr><td>${Number(i.cantidad)} ${esc(i.unidad)} × ${Number(i.precio_unitario).toFixed(2)}</td><td></td><td class="d">${Number(i.subtotal).toFixed(2)}</td></tr>`
        : `<tr><td>${Number(i.cantidad)}</td><td>${esc(i.unidad)}</td><td>${esc(i.codigo)}</td><td>${esc(i.descripcion)}</td><td class="d">${Number(i.precio_unitario).toFixed(2)}</td><td class="d">${Number(i.subtotal).toFixed(2)}</td></tr>`
    )
    .join('')
  const pagos = v.forma_pago === 'Credito'
    ? v.cuotas.map((c) => `Cuota ${c.numero_cuota}: ${dinero(c.monto, v.moneda)} vence ${esc(c.fecha_vencimiento?.slice(0, 10))}`).join('<br>')
    : v.pagos.map((p) => `${esc(p.metodo.charAt(0).toUpperCase() + p.metodo.slice(1))}: ${dinero(p.monto, v.moneda)}`).join(' · ') + (v.vuelto > 0 ? ` · Vuelto: ${dinero(v.vuelto, v.moneda)}` : '')
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(v.numero_interno)}</title><style>
@page { size: ${ticket ? `${ancho} auto` : 'A4'}; margin: ${ticket ? '3mm' : '12mm'}; }
* { box-sizing: border-box; }
body { font-family: ${ticket ? "'Courier New', monospace" : 'Arial, Helvetica, sans-serif'}; font-size: ${formato === 'ticket-58' ? '9px' : ticket ? '11px' : '12px'}; color: #111; margin: 0; width: ${ticket ? `calc(${ancho} - 6mm)` : 'auto'}; }
.cab { display: ${ticket ? 'block' : 'flex'}; justify-content: space-between; gap: 16px; text-align: ${ticket ? 'center' : 'left'}; }
.caja { border: ${ticket ? '0' : '1.5px solid #111'}; border-radius: 8px; padding: ${ticket ? '4px 0' : '10px 18px'}; text-align: center; min-width: 200px; }
h1 { font-size: ${ticket ? '1.15em' : '1.35em'}; margin: 0 0 2px; } h2 { font-size: 1.1em; margin: 2px 0; }
table { width: 100%; border-collapse: collapse; margin-top: 10px; }
th { text-align: left; border-bottom: 1px solid #111; padding: 4px 2px; font-size: .9em; } td { padding: 3px 2px; vertical-align: top; }
.d { text-align: right; white-space: nowrap; } .linea { border-top: 1px dashed #555; margin: 8px 0; }
.tot { font-size: 1.2em; font-weight: bold; } .nota { font-size: .85em; color: #444; text-align: center; margin-top: 12px; }
.anulada { color: #b91c1c; font-weight: bold; text-align: center; font-size: 1.3em; border: 2px solid #b91c1c; padding: 4px; margin: 8px 0; }
img.logo { max-height: ${ticket ? '40px' : '60px'}; }
</style></head><body>
<div class="cab"><div>${e.logo_url ? `<img class="logo" src="${esc(e.logo_url)}" alt="">` : ''}<h1>${esc(e.nombre_comercial || e.razon_social)}</h1>
${e.nombre_comercial ? `<div>${esc(e.razon_social)}</div>` : ''}<div>RUC ${esc(e.ruc)}</div><div>${esc(e.direccion)}</div></div>
<div class="caja"><h2>NOTA DE SALIDA</h2><div><b>${esc(v.numero_interno)}</b></div></div></div>
${v.estado === 'anulada' ? '<div class="anulada">ANULADA</div>' : ''}
<div class="linea"></div>
<div><b>Fecha:</b> ${esc(fecha)}</div>
<div><b>Cliente:</b> ${esc(v.cliente_razon_social)}${v.cliente_tipo_doc !== '0' ? ` · ${v.cliente_tipo_doc === '6' ? 'RUC' : 'DOC'} ${esc(v.cliente_num_doc)}` : ''}</div>
${v.cliente_direccion ? `<div><b>Dirección:</b> ${esc(v.cliente_direccion)}</div>` : ''}
<div><b>Forma de pago:</b> ${v.forma_pago === 'Credito' ? 'Crédito' : 'Contado'}</div>
<table>${ticket ? '' : '<thead><tr><th>Cant.</th><th>U.M.</th><th>Código</th><th>Descripción</th><th class="d">P. Unit.</th><th class="d">Importe</th></tr></thead>'}<tbody>${filas}</tbody></table>
<div class="linea"></div>
${v.total_descuentos > 0 ? `<div class="d">Descuentos: −${dinero(v.total_descuentos, v.moneda)}</div>` : ''}
<div class="d tot">TOTAL: ${dinero(v.total, v.moneda)}</div>
<div style="margin-top:6px">${pagos}</div>
<div class="nota">Documento interno de control. No es comprobante de pago ni tiene validez tributaria.<br>Puede solicitar su boleta o factura.</div>
</body></html>`
}

/** Vista previa e impresión de una nota de salida, con selector A4 / 80 mm / 58 mm. */
export function ImpresionNotaSalida({ ventaId, onCerrar }: { ventaId: number; onCerrar: () => void }) {
  const { empresa } = useSesion()
  const [formato, setFormato] = useState<FormatoNs>('ticket-80')
  const marco = useRef<HTMLIFrameElement>(null)
  const venta = useQuery({ queryKey: ['ventas', ventaId], queryFn: () => api.get<VentaDetalle>(`/ventas/${ventaId}`) })
  const datos = useQuery({ queryKey: ['empresa'], queryFn: () => api.get<EmpresaDatos>('/empresa') })

  useEffect(() => {
    const tecla = (e: KeyboardEvent) => e.key === 'Escape' && onCerrar()
    window.addEventListener('keydown', tecla)
    return () => window.removeEventListener('keydown', tecla)
  }, [onCerrar])

  const html = useMemo(
    () => (venta.data && datos.data ? htmlNotaSalida(venta.data, datos.data, formato) : ''),
    [venta.data, datos.data, formato]
  )
  const error = venta.error ?? datos.error
  const anchoVista = formato === 'a4' ? 'w-[210mm]' : formato === 'ticket-80' ? 'w-[80mm]' : 'w-[58mm]'

  return createPortal(
    <div className="fixed inset-0 z-50 flex bg-slate-900/70 p-2 backdrop-blur-sm sm:p-4" role="dialog" aria-modal="true" aria-label="Vista previa de la nota de salida">
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl bg-slate-800 shadow-2xl">
        <div className="flex items-center gap-3 border-b border-slate-700 px-4 py-2.5 text-slate-100">
          <Printer className="size-4 text-slate-400" />
          <span className="font-medium">{venta.data?.numero_interno ?? 'Nota de salida'}</span>
          <span className="text-sm text-slate-400">· {FORMATOS.find((f) => f.valor === formato)?.etiqueta} · {empresa?.razon_social}</span>
        </div>
        <div className="relative flex flex-1 justify-center overflow-auto bg-slate-600 p-4">
          {!html && !error && <span className="m-auto flex items-center gap-2 text-sm text-slate-200"><Loader2 className="size-4 animate-spin" /> Preparando…</span>}
          {error && <p className="m-auto text-sm text-rose-200">{mensajeError(error)}</p>}
          {html && <iframe ref={marco} srcDoc={html} title="Nota de salida" className={cn('h-full min-h-[70vh] bg-white shadow-lg', anchoVista)} />}
        </div>
      </div>
      <div className="ml-2 flex w-16 shrink-0 flex-col items-center gap-2 rounded-xl bg-white py-3 shadow-2xl sm:ml-3">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">Formato</span>
        {FORMATOS.map((f) => (
          <button
            key={f.valor}
            onClick={() => setFormato(f.valor)}
            title={f.etiqueta}
            aria-pressed={formato === f.valor}
            className={cn('grid size-11 place-items-center rounded-full border text-sm font-bold', formato === f.valor ? 'border-acento-600 bg-acento-600 text-white' : 'border-slate-200 text-slate-700 hover:bg-slate-50')}
          >
            {f.corto}
          </button>
        ))}
        <div className="my-1 h-px w-8 bg-slate-200" />
        <button
          onClick={() => marco.current?.contentWindow?.print()}
          disabled={!html}
          title="Imprimir"
          aria-label="Imprimir"
          className="grid size-11 place-items-center rounded-full border border-acento-600 bg-acento-50 text-acento-700 hover:bg-acento-100 disabled:opacity-40"
        >
          <Printer className="size-4" />
        </button>
        <div className="mt-auto" />
        <button onClick={onCerrar} title="Cerrar (Esc)" aria-label="Cerrar" className="grid size-11 place-items-center rounded-full border border-slate-200 text-slate-600 hover:bg-slate-50">
          <X className="size-4" />
        </button>
      </div>
    </div>,
    document.body
  )
}
