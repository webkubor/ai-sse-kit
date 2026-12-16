export { streamSSE, readSSE, extractHTTPError, isAbortError, createStreamingController } from './transport'
export type { SSEEvent, StreamSSEOptions, StreamingController } from './transport'

export { createEventSubscription } from './subscription'
export type { EventSubscription, EventSubscriptionOptions, EventSubscriptionState } from './subscription'

export { createOpenAIStream, createAnthropicStream, createResponsesStream, createCustomJSONStream } from './adapters'
export type { AdapterOptions, CustomJSONStreamConfig } from './adapters'

export {
  anthropicToOpenAI,
  openaiToAnthropic,
  roundTripCheck,
  KNOWN_LOSSY,
} from './convert'
export type {
  AnthropicContentBlock,
  AnthropicMessage,
  AnthropicRequestBody,
  AnthropicTool,
  ConversionOptions,
  LossyReason,
  OpenAIContentPart,
  OpenAIMessage,
  OpenAIRequestBody,
  OpenAIToolCall,
} from './convert'

export { patchLastAssistant, patchMessageById } from './apply'
