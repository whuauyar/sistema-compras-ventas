import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Ban, Printer, Receipt } from 'lucide-react'
import { toast } from 'sonner'
import { api, mensajeError } from '@/lib/api'
import { NOMBRE_DOCUMENTO, useSesion, type DocumentoVenta } from '@/lib/sesion'
import type { Paginado } from '@/lib/tipos'
import type { EstadoSunat } from '@/lib/sunat'
import { fecha, soles } from '@/lib/utils'
import { Paginacion, useDebounce } from '@/components/comunes'
import { EstadoSunatBadge } from '@/components/EstadoSunat'
import { ImpresionNotaSalida } from '@/components/ImpresionNotaSalida'
import { Boton, Campo, Cargando, Dialogo, Encabezado, Entrada, Insignia, Selector, Tabla, Vacio } from '@/components/ui'

interface VentaFila {
  id: number
  fecha: string
  tipo_documento: DocumentoVenta
  numero_interno: string | null
  cliente_razon_social: string
  cliente_num_doc: string
  forma_pago: string
  total: number
  costo_total: number
  moneda: string
  estado: string
  comprobante: null | { id: number; numero_completo: string | null; sunat_estado: EstadoSunat; sunat_codigo: string | null; sunat_descripcion: string | null }
}

export function Ventas() {
  const { puede } = useSesion()
  const [buscar, setBuscar] = useState('')
  const [tipo, setTipo] = useState('')
  const [pagina, setPagina] = useState(1)
  const [imprimir, setImprimir] = useState<number | null>(null)
  const [anular, setAnular] = useState<VentaFila | null>(null)
  const b = useDebounce(buscar)
  const params = new URLSearchParams({ pagina: String(pagina), buscar: b })
  if (tipo) params.set('tipo_documento', tipo)
  const lista = useQuery({ queryKey: ['ventas', params.toString()], queryFn: () => api.get<Paginado<VentaFila>>(`/ventas?${params}`) })
  return (
    <>
      <Encabezado titulo="Ventas" descripcion="Cada venta con su comprobante y estado SUNAT. Las notas de salida son internas." />
      <div className="mb-4 flex flex-wrap gap-3">
        <Entrada className="max-w-sm" placeholder="Número, cliente o documento" value={buscar} onChange={(e) => (setBuscar(e.target.value), setPagina(1))} />
        <Selector className="w-60" value={tipo} onChange={(e) => (setTipo(e.target.value), setPagina(1))} aria-label="Tipo de documento">
          <option value="">Todos los documentos</option>
          {(['03', '01', 'NS'] as const).map((d) => <option key={d} value={d}>{NOMBRE_DOCUMENTO[d]}</option>)}
        </Selector>
      </div>
      {lista.isLoading ? <Cargando /> : !lista.data?.data.length ? (
        <Vacio icono={<Receipt className="size-8" />} titulo="Sin ventas" />
      ) : (
        <>
          <Tabla>
            <thead><tr><th>Documento</th><th className="hidden md:table-cell">Fecha</th><th>Cliente</th><th>Pago</th><th className="text-right">Total</th><th className="hidden text-right md:table-cell">Margen</th><th>SUNAT</th><th /></tr></thead>
            <tbody>
              {lista.data.data.map((v) => {
                const base = v.total / 1.18
                const ns = v.tipo_documento === 'NS'
                return (
                  <tr key={v.id} className={v.estado === 'anulada' ? 'opacity-60' : ''}>
                    <td>
                      {v.comprobante ? (
                        <Link to={`/ventas/comprobantes/${v.comprobante.id}`} className="font-medium text-acento-700 hover:underline">{v.comprobante.numero_completo ?? 'En cola'}</Link>
                      ) : (
                        <span className="font-medium">{v.numero_interno ?? `V-${v.id}`}</span>
                      )}
                      {ns && <Insignia className="ml-2 bg-violet-50 text-violet-700 ring-violet-200">nota de salida</Insignia>}
                      {v.estado === 'anulada' && <Insignia className="ml-2 bg-slate-100 text-slate-500 ring-slate-200">anulada</Insignia>}
                    </td>
                    <td className="hidden md:table-cell">{fecha(v.fecha)}</td>
                    <td className="max-w-[14rem] truncate">{v.cliente_razon_social}</td>
                    <td>{v.forma_pago}</td>
                    <td className="text-right tabular-nums">{soles(v.total, v.moneda)}</td>
                    <td className="hidden text-right tabular-nums text-slate-500 md:table-cell">{v.costo_total > 0 ? `${Math.round(((base - v.costo_total) / base) * 100)}%` : '—'}</td>
                    <td>
                      {v.comprobante && <EstadoSunatBadge estado={v.comprobante.sunat_estado} codigo={v.comprobante.sunat_codigo} descripcion={v.comprobante.sunat_descripcion} />}
                      {ns && <span className="text-xs text-slate-400">No aplica</span>}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {ns && (
                        <>
                          <Boton variante="fantasma" tamano="sm" title="Imprimir" aria-label={`Imprimir ${v.numero_interno}`} onClick={() => setImprimir(v.id)}><Printer className="size-4" /></Boton>
                          {puede('ventas.anular') && v.estado !== 'anulada' && (
                            <Boton variante="fantasma" tamano="sm" title="Anular" aria-label={`Anular ${v.numero_interno}`} onClick={() => setAnular(v)}><Ban className="size-4 text-rose-600" /></Boton>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </Tabla>
          <Paginacion meta={lista.data.meta} pagina={pagina} onCambio={setPagina} />
        </>
      )}
      {imprimir && <ImpresionNotaSalida ventaId={imprimir} onCerrar={() => setImprimir(null)} />}
      {anular && <AnularNotaSalida venta={anular} onCerrar={() => setAnular(null)} />}
    </>
  )
}

function AnularNotaSalida({ venta, onCerrar }: { venta: VentaFila; onCerrar: () => void }) {
  const qc = useQueryClient()
  const [motivo, setMotivo] = useState('')
  const [enviando, setEnviando] = useState(false)
  const confirmar = async () => {
    setEnviando(true)
    try {
      await api.post(`/ventas/${venta.id}/anular`, { motivo: motivo.trim() })
      toast.success(`${venta.numero_interno} anulada. El stock fue repuesto.`)
      qc.invalidateQueries({ queryKey: ['ventas'] })
      qc.invalidateQueries({ queryKey: ['productos'] })
      onCerrar()
    } catch (e) {
      toast.error(mensajeError(e))
    } finally {
      setEnviando(false)
    }
  }
  return (
    <Dialogo abierto titulo={`Anular ${venta.numero_interno}`} onCerrar={onCerrar}>
      <div className="flex flex-col gap-4 text-sm">
        <p className="text-slate-600">
          Se repone el stock y se anulan sus cuotas. Si la caja de la venta sigue abierta, se registra la devolución del dinero como egreso. No se puede deshacer.
        </p>
        <Campo etiqueta="Motivo"><Entrada value={motivo} maxLength={200} onChange={(e) => setMotivo(e.target.value)} autoFocus /></Campo>
        <div className="flex justify-end gap-2">
          <Boton variante="secundario" onClick={onCerrar}>Cancelar</Boton>
          <Boton variante="peligro" onClick={confirmar} cargando={enviando} disabled={motivo.trim().length < 3}>Anular</Boton>
        </div>
      </div>
    </Dialogo>
  )
}
