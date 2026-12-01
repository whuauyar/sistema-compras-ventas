import { useRef, useState, type ReactNode } from 'react'
import { Download, FileSpreadsheet, TriangleAlert, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError, mensajeError } from '@/lib/api'
import { Boton } from '@/components/ui'

/** Descarga autenticada de un archivo (plantillas Excel). */
async function descargar(ruta: string) {
  try {
    const { blob, nombre } = await api.blob(ruta)
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = nombre
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (e) {
    toast.error(mensajeError(e))
  }
}

interface Props<T> {
  /** Botones de descarga de plantilla: [etiqueta, ruta]. */
  plantillas: Array<{ etiqueta: string; ruta: string }>
  /** Ruta POST que recibe el archivo (campo "archivo"). */
  ruta: string
  /** Campos adicionales del formulario multipart. */
  extras?: Record<string, string>
  /** Contenido entre la descarga y la subida (p.ej. selectores). */
  children?: ReactNode
  deshabilitado?: boolean
  onImportado: (r: T) => void
}

/**
 * Flujo de importación en 3 pasos: descargar plantilla → completarla → subirla.
 * La importación es todo-o-nada: si hay errores se listan por fila y no se carga nada.
 */
export function ImportarExcel<T>({ plantillas, ruta, extras, children, deshabilitado, onImportado }: Props<T>) {
  const entrada = useRef<HTMLInputElement>(null)
  const [archivo, setArchivo] = useState<File | null>(null)
  const [subiendo, setSubiendo] = useState(false)
  const [errores, setErrores] = useState<Array<{ campo?: string; mensaje: string }>>([])
  const [mensaje, setMensaje] = useState('')

  const subir = async () => {
    if (!archivo) return
    setSubiendo(true)
    setErrores([])
    setMensaje('')
    try {
      const f = new FormData()
      f.append('archivo', archivo)
      for (const [k, v] of Object.entries(extras ?? {})) if (v !== '') f.append(k, v)
      onImportado(await api.post<T>(ruta, f))
      setArchivo(null)
      if (entrada.current) entrada.current.value = ''
    } catch (e) {
      if (e instanceof ApiError && e.errores.length > 0) {
        setMensaje(e.message)
        setErrores(e.errores)
      } else toast.error(mensajeError(e))
    } finally {
      setSubiendo(false)
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <ol className="flex flex-col gap-4 text-sm">
        <li className="flex flex-col gap-2">
          <span className="font-medium">1. Descargue la plantilla</span>
          <div className="flex flex-wrap gap-2">
            {plantillas.map((p) => (
              <Boton key={p.ruta} type="button" variante="secundario" tamano="sm" disabled={deshabilitado} onClick={() => descargar(p.ruta)}>
                <Download className="size-4" /> {p.etiqueta}
              </Boton>
            ))}
          </div>
        </li>
        {children && <li className="flex flex-col gap-2">{children}</li>}
        <li className="flex flex-col gap-2">
          <span className="font-medium">{children ? '3' : '2'}. Complete la hoja y súbala</span>
          <label className="flex cursor-pointer items-center gap-3 rounded-md border border-dashed border-slate-300 p-3 hover:border-acento-600">
            <FileSpreadsheet className="size-5 text-emerald-600" />
            <span className="min-w-0 flex-1 truncate text-slate-600">{archivo ? archivo.name : 'Elegir archivo .xlsx (máx. 5 MB)'}</span>
            <input
              ref={entrada}
              type="file"
              accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="sr-only"
              onChange={(e) => (setArchivo(e.target.files?.[0] ?? null), setErrores([]), setMensaje(''))}
            />
          </label>
        </li>
      </ol>
      {errores.length > 0 && (
        <div className="rounded-md border border-rose-200 bg-rose-50 p-3 text-sm" role="alert">
          <p className="flex items-center gap-2 font-medium text-rose-800"><TriangleAlert className="size-4" /> {mensaje}</p>
          <ul className="mt-2 max-h-56 overflow-auto text-rose-700">
            {errores.map((e, i) => (
              <li key={i} className="border-t border-rose-100 py-1 first:border-0">
                {e.campo && <span className="font-mono text-xs">{e.campo}: </span>}
                {e.mensaje}
              </li>
            ))}
          </ul>
        </div>
      )}
      <Boton type="button" onClick={subir} cargando={subiendo} disabled={!archivo || deshabilitado} className="self-start">
        <Upload className="size-4" /> Importar
      </Boton>
    </div>
  )
}
