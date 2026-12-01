/** Documento interno de venta: no se envía a SUNAT ni tiene validez tributaria. */
export const NOTA_SALIDA = 'NS'
export const SERIE_NOTA_SALIDA = 'NS01'

/** Documentos que el configurador permite habilitar para vender. */
export const DOCUMENTOS_VENTA = ['03', '01', NOTA_SALIDA] as const
export type DocumentoVenta = (typeof DOCUMENTOS_VENTA)[number]

export const NOMBRE_DOCUMENTO_VENTA: Record<DocumentoVenta, string> = {
  '03': 'Boleta',
  '01': 'Factura',
  'NS': 'Nota de salida',
}
