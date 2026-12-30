// The local status API only exposes these categories, never raw exceptions, headers or inputs.
const reasons = new Set(['tls','network','auth','permission','quota','rate_limit','service',
  'route','format','catalogue','request','unknown']);
export const safeReason = value => reasons.has(value) ? value : 'unknown';

export function diagnoseAgentError(error) {
  let reason = 'unknown';
  for (let e=error, depth=0; e && depth<6; e=e.cause, depth++) {
    if (reasons.has(e.reason)) return e.reason;
    const code = e.code ?? e.error?.code ?? e.turn?.error?.code ?? e.error?.type;
    if (typeof code === 'string') {
      if (/^(?:CERT_|ERR_TLS_CERT_|UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/.test(code)) return 'tls';
      if (/^(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EPIPE|UND_ERR_)/.test(code)) return 'network';
      if (/^(?:TEST_BOOK_READ_FAILED|BRIDGE_)/.test(code)) return 'catalogue';
      if (['insufficient_quota','billing_hard_limit_reached','usage_limit_exceeded','session_budget_exceeded',
        'credit_balance_exhausted','billing_not_active',
        'organization_usage_limit_exceeded','project_spend_limit_exceeded','organization_spend_limit_exceeded'].includes(code)) return 'quota';
      if (code==='rate_limit_exceeded') return 'rate_limit';
      if (code==='invalid_api_key' || code==='authentication_error') return 'auth';
      if (code==='resource_not_found') return 'permission';
      if (code==='invalid_request') return 'request';
      if (['server_error','server_overloaded','internal_error','flex_unavailable'].includes(code)) return 'service';
      if (code==='request_timeout' || code==='connection_failed') reason='network';
    }
    if (e.status===401) return 'auth';
    if (e.status===403 || e.status===404) return 'permission';
    if (e.status===429) return 'rate_limit';
    if (e.status>=500 && e.status<600) return 'service';
    if (e.status===408 || ['APIConnectionError','APIConnectionTimeoutError'].includes(e.constructor?.name)) reason='network';
    else if (e.status>=400 && e.status<500) reason='request';
    if (['Ambiguous specialist request.','Specialist request rejected','Missing sales intent.'].includes(e.message)) return 'route';
    if (['Invalid Sales Agent JSON.','Invalid Sales Agent messages.','Invalid General Agent reply.',
      'Invalid customer reply'].includes(e.message)) return 'format';
  }
  return reason;
}
