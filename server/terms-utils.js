export function hasRequiredTermsConsent(input) {
  return input?.termsAccepted === true && input?.imageAuthorization === true
}
