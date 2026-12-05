'use strict';

const STRICT_TRANSPORT_SECURITY_HEADER = 'Strict-Transport-Security';
const STAGED_HSTS_POLICY = 'max-age=86400';

function isRailwayHttpsRequest(request) {
  const forwardedProto = request?.headers?.['x-forwarded-proto'];
  return typeof forwardedProto === 'string' && forwardedProto.trim().toLowerCase() === 'https';
}

function applyRailwayHsts(request, response) {
  if (!isRailwayHttpsRequest(request)) return false;

  // Railway terminates public TLS and supplies this single-hop protocol value.
  // setHeader replaces a prior value so the application emits at most one policy.
  response.setHeader(STRICT_TRANSPORT_SECURITY_HEADER, STAGED_HSTS_POLICY);
  return true;
}

function createRailwayHstsMiddleware() {
  return (request, response, next) => {
    applyRailwayHsts(request, response);
    return next();
  };
}

module.exports = {
  STRICT_TRANSPORT_SECURITY_HEADER,
  STAGED_HSTS_POLICY,
  isRailwayHttpsRequest,
  applyRailwayHsts,
  createRailwayHstsMiddleware,
};
