export {
  applyReplaceLexiconToText,
  BUILTIN_LEXICON,
  formatLexiconReason,
  resolveEffectiveLexicon,
  scanLexiconSpans,
  type LexiconMatch,
} from './lexicon';
export { scanNormalizerSpans, type NormalizerMatch } from './normalizer';
export {
  DEFAULT_PROSODY_BY_ROLE,
  getApplicableReadingOptions,
  getReadingOption,
  READING_OPTIONS,
  resolveReadingProfile,
  type ReadingOption,
  type ReadingOptionSettings,
  type ReadingProfile,
  type SpanActionKind,
  type SpanType,
} from './options';
export {
  annotateText,
  renderDocumentScript,
  renderSentenceScript,
  SPAN_TYPE_LABELS,
  type DocumentScript,
  type RenderSentenceOptions,
  type Span,
  type SpanEdit,
  type SpokenSentence,
} from './script';
export {
  buildRoleSsmlNodes,
  escapeXml,
  inferVoiceTier,
  serializeSsml,
  TIER_SSML_CAPABILITIES,
  validateSsmlWellFormed,
  type ProsodySpec,
  type SsmlNode,
  type TierSsmlCapabilities,
} from './ssml-builder';
