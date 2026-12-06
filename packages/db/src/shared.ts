export * from "./shared/annotation-utils";
export * from "./shared/validation-utils";
export * from "./shared/aggregate-rules";
export { NOT_DIMENSION_REASON } from "./shared/consts";
// Read seals and ciphertext-search checks — for sibling adapter plugins
// (e.g. the MongoDB plugin's Atlas Search annotations)
export { ENCRYPTED_INCOMPATIBLE, ENCRYPTED_SEARCH_FEATURES } from "./shared/search-fields";
export {
  encryptedAncestorName,
  encryptedSearchProblem,
  encryptedTypeSearchProblem,
  findStoredField,
  isNavProp,
  NAV_ANNOTATIONS,
  refuseCiphertext,
  viewFieldSeals,
  type TViewFieldSeals,
} from "./shared/view-validation";
// Key-order-independent JSON
export { stableJson } from "./shared/object";
