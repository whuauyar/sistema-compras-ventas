import type { HttpContext } from '@adonisjs/core/http'
import { ReglaNegocioError } from '#exceptions/regla_negocio_error'
import '#types/http_context'
import { auditarCtx } from '#services/auditoria_service'
import { actualizarEmpresaValidator } from '#validators/empresa'

function vistaEmpresa(empresa: import('#models/empresa').default) {
  return { ...empresa.serialize(), sunat_api_key: empresa.apiKeyEnmascarada() }
}

export default class EmpresasController {
  async show(ctx: HttpContext) {
    return vistaEmpresa(ctx.empresa)
  }

  async update(ctx: HttpContext) {
    const datos = await ctx.request.validateUsing(actualizarEmpresaValidator)
    const empresa = ctx.empresa
    const documentos = datos.documentos_venta ?? empresa.documentosVenta
    const predeterminado =
      datos.documento_venta_predeterminado ?? empresa.documentoVentaPredeterminado
    if (!documentos.includes(predeterminado)) {
      throw new ReglaNegocioError('El documento predeterminado debe estar habilitado.', [
        { campo: 'documento_venta_predeterminado', mensaje: 'Habilítelo primero.' },
      ])
    }
    const antes = empresa.serialize()
    empresa.merge({
      documentosVenta: documentos,
      documentoVentaPredeterminado: predeterminado,
      nombreComercial:
        datos.nombre_comercial === undefined ? empresa.nombreComercial : datos.nombre_comercial,
      formatoImpresion: datos.formato_impresion ?? empresa.formatoImpresion,
      permitirVentaSinStock: datos.permitir_venta_sin_stock ?? empresa.permitirVentaSinStock,
    })
    await empresa.save()
    await auditarCtx(ctx, 'empresa.actualizar', 'empresa', empresa.id, {
      antes,
      despues: empresa.serialize(),
    })
    return vistaEmpresa(empresa)
  }
}
