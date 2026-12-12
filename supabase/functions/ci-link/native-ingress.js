export function isNativeRequest(pathname, hasNative) {
  return hasNative === true || (typeof pathname === "string" && pathname.replace(/\/+$/, "").endsWith("/native"));
}

export function isNativeMode(mode) {
  return typeof mode === "string" && /^native(?:[. :/_-]|$)/i.test(mode.trim());
}

export function nativeDecision(method) {
  if (method === "OPTIONS") return {status:204,body:null};
  if (method === "GET") return {status:200,body:{ok:true,contract:"ci-link/native-discovery-v1",coordinate:"CI.LINK.NATIVE",state:"DISCOVERY_ONLY",transport:"cloud-https",intakeEnabled:false,authorizationState:"UNVERIFIED",operationState:"NOT_VERIFIED",executionEnabled:false,requirements:["independently_verified_principal","scoped_operation_binding","durable_original_operation","challenge_result_verification"],evidence:{localRuntimeCalled:false,liveContactVerified:false}}};
  if (method === "POST") return {status:403,body:{ok:false,contract:"ci-link/native-discovery-v1",error:"native_binding_required",intakeEnabled:false,executionEnabled:false}};
  return {status:405,body:{ok:false,error:"method_not_allowed"}};
}

// Negative gate only. No identity or authority is derived from this unverified payload.
// Direct user tokens still go through Supabase Auth in optionalUser.
export function denyLegacyOAuth(authorization) {
  const match = /^Bearer\s+(.+)$/i.exec(authorization || "");
  if (!match) return false;
  const parts = match[1].trim().split(".");
  if (parts.length !== 3) return false;
  try {
    const raw = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    const claims = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Uint8Array.from(raw,c=>c.charCodeAt(0))));
    return !claims || typeof claims !== "object" || Array.isArray(claims) || Object.hasOwn(claims, "client_id");
  } catch { return true; }
}
