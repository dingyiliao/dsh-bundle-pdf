import type { Context } from '@deepseek-ai/cordis'
import { engineBinding } from '../index.js'
import { defaultSettings } from '../../../shared/contracts.js'

/** PDF UI and tools bind the same Host-owned settings; other consumers keep their own defaults. */
export function createPdfEngineRouting(ctx: Pick<Context, 'get'>) {
  const bindings = () => {
    const settings = ctx.get('pdfAiSettings')?.()
    return settings ? {
      binding: engineBinding('image', settings.imageEngine ?? 'dsh-vision', settings.engineConfigurations),
      ocrBinding: engineBinding('ocr', settings.ocrEngine ?? defaultSettings.ocrEngine!, settings.engineConfigurations),
    } : undefined
  }
  return {
    bindings,
    ocr() {
      const service = ctx.get('ocr'), binding = bindings()?.ocrBinding
      if (!service) return undefined
      return {
        selectedDescriptor: () => service.selectedDescriptor(binding),
        availability: (sessionId: string, signal?: AbortSignal) => service.availability(sessionId, signal, binding),
        recognize: (request: Parameters<typeof service.recognize>[0]) => service.recognize({ ...request, binding }),
        stageImage: (request: Parameters<typeof service.stageImage>[0], hooks?: Parameters<typeof service.stageImage>[1]) =>
          service.stageImage({ ...request, binding }, hooks),
      }
    },
    image() {
      const service = ctx.get('imageUnderstanding'), selected = bindings()
      if (!service) return undefined
      return {
        availability: (sessionId: string, signal: AbortSignal) => service.availability(sessionId, signal, selected?.binding),
      }
    },
  }
}
