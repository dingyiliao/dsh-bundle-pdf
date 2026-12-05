import { z } from 'zod'

export const PDF_MODEL_OPTIONS_METHOD = 'pdf.model-options'
const purposeSchema = z.enum(['image', 'translation'])
export type ModelOptionsPurpose = z.infer<typeof purposeSchema>
export const modelOptionsRequestSchema = z.object({ purpose: purposeSchema.optional() }).strict().default({})
const identifier = z.string().min(1).max(512)
const name = z.string().min(1).max(512)
export const modelReasoningSchema = z.object({
  efforts: z.array(z.object({ id: identifier, name }).strict()).max(32),
  defaultEffort: identifier.optional(),
}).strict()
export const modelOptionSchema = z.object({
  id: identifier, name, reasoning: modelReasoningSchema.optional(),
}).strict()
export const modelOptionsCatalogSchema = z.object({
  groups: z.array(z.object({ id: identifier, name,
    models: z.array(modelOptionSchema).max(1024),
  }).strict()).max(64),
  failures: z.array(z.object({ id: identifier, name, message: z.string().min(1).max(2048) }).strict()).max(128),
}).strict()
export type ModelOption = z.infer<typeof modelOptionSchema>
export type ModelOptionsCatalog = z.infer<typeof modelOptionsCatalogSchema>
