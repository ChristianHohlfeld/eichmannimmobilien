/**
 * Immowelt SOAP API – read-only transport and response parsing.
 *
 *   EstateService.GetListWithSortV2           list of the customer's active offers (paged)
 *   EstateExpose.GetEstateExposeByEstateGuid  full exposé (XmlExpose) of one offer
 *
 * Nothing in this module writes to Immowelt. The API key travels in the SOAP header only and
 * never appears in errors, logs or return values.
 *
 * GetListCustomerProjects / GetListCustomerProjectsV2 were shut down by Immowelt and are not
 * used, not retried and not used as a fallback.
 */
import { parseXml, XmlError, child, childrenNamed, descendants, firstDescendant, textContent, attr, attributes, elements } from "./xml.mjs";
import { normalizeGuid, normalizeOnlineId, normalizeEstateId } from "./identity.mjs";

export const ESTATE_SERVICE_URL = "https://api.immowelt.de/WebServices/EstateService.asmx";
export const ESTATE_EXPOSE_URL = "https://api.immowelt.de/WebServices/EstateExpose.asmx";
export const ACTION_LIST = "http://immowelt.de/services/GetListWithSortV2";
export const ACTION_EXPOSE = "http://immowelt.de/GetEstateExposeByEstateGuid";
export const ACTION_BY_GUIDS = "http://immowelt.de/services/GetListByEstateGuids";
const NS_SERVICES = "http://immowelt.de/services";
const NS_EXPOSE = "http://immowelt.de/";

const LIST_METHOD = "GetListWithSortV2";
const BY_GUIDS_METHOD = "GetListByEstateGuids";
const KNOWN_DEPRECATION_RE = /GetListCustomerProjects(?:V2)? is deprecated and no longer served\.?/i;
const CREATE_DATE_RE = /^(\d{2})\.(\d{2})\.(\d{4}) (\d{2}):(\d{2}):(\d{2})$/;

export class ImmoweltError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "ImmoweltError";
    this.code = code;
    Object.assign(this, extra);
  }
}

function xmlEscape(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Element order follows the live WSDL sequence of GetListWithSortV2:
 * GeoID, parameter (optional, omitted), CurrentPage, PageSize, ls, UseBigImage.
 * Without GeoID the service answers Status=UnknownLocation.
 */
export function buildListEnvelope(apiKey, { geoId = 108, page = 1, pageSize = 50, sort = "createdatedesc", useBigImage = false } = {}) {
  const g = Number(geoId);
  const p = Number(page);
  const s = Number(pageSize);
  if (!Number.isInteger(g) || g <= 0) throw new ImmoweltError("immowelt_config", "GeoID ungültig");
  if (!Number.isInteger(p) || p < 1 || !Number.isInteger(s) || s < 1 || s > 200) throw new ImmoweltError("immowelt_config", "Seite/Seitengröße ungültig");
  if (!/^[A-Za-z]{1,40}$/.test(sort)) throw new ImmoweltError("immowelt_config", "Sortierung ungültig");
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="${NS_SERVICES}">
  <soap:Header>
    <tns:ListAuthenticationHeader>
      <tns:ApiKey>${xmlEscape(apiKey)}</tns:ApiKey>
    </tns:ListAuthenticationHeader>
  </soap:Header>
  <soap:Body>
    <tns:GetListWithSortV2>
      <tns:GeoID>${g}</tns:GeoID>
      <tns:CurrentPage>${p}</tns:CurrentPage>
      <tns:PageSize>${s}</tns:PageSize>
      <tns:ls>${sort}</tns:ls>
      <tns:UseBigImage>${useBigImage === true ? "true" : "false"}</tns:UseBigImage>
    </tns:GetListWithSortV2>
  </soap:Body>
</soap:Envelope>`;
}

/** Optional diagnostic helper – never used to merge offers into the production inventory. */
export function buildByGuidsEnvelope(apiKey, guids) {
  const clean = (guids || []).map((g) => String(g).replace(/-/g, "").toUpperCase());
  if (!clean.length || clean.some((g) => !/^[0-9A-F]{32}$/.test(g))) throw new ImmoweltError("immowelt_config", "GUID-Liste ungültig");
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="${NS_SERVICES}">
  <soap:Header>
    <tns:ListAuthenticationHeader>
      <tns:ApiKey>${xmlEscape(apiKey)}</tns:ApiKey>
    </tns:ListAuthenticationHeader>
  </soap:Header>
  <soap:Body>
    <tns:GetListByEstateGuids>
      <tns:EstateGuids>${clean.join(",")}</tns:EstateGuids>
    </tns:GetListByEstateGuids>
  </soap:Body>
</soap:Envelope>`;
}

export function buildExposeEnvelope(apiKey, estateGuid) {
  const guid = normalizeGuid(estateGuid);
  if (!guid) throw new ImmoweltError("immowelt_config", "Exposé-GUID ungültig");
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:tns="${NS_EXPOSE}">
  <soap:Header>
    <tns:ExposeAuthenticationHeader>
      <tns:ApiKey>${xmlEscape(apiKey)}</tns:ApiKey>
    </tns:ExposeAuthenticationHeader>
  </soap:Header>
  <soap:Body>
    <tns:GetEstateExposeByEstateGuid>
      <tns:EstateGuid>${guid}</tns:EstateGuid>
    </tns:GetEstateExposeByEstateGuid>
  </soap:Body>
</soap:Envelope>`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set(["immowelt_timeout", "immowelt_network", "immowelt_http_5xx", "immowelt_throttled", "immowelt_truncated"]);

function isRetryable(err) {
  if (!(err instanceof ImmoweltError)) return false;
  if (RETRYABLE.has(err.code)) return true;
  // Generic SOAP faults on HTTP 5xx are treated as transient server errors.
  return err.code === "immowelt_soap_fault" && Number(err.status) >= 500 && Number(err.status) <= 599;
}

/**
 * Parse CreateDate as delivered by Immowelt: "DD.MM.YYYY HH:mm:ss".
 * Returns epoch millis, or null when the value is missing or not exactly that format.
 */
export function parseCreateDate(value) {
  const m = CREATE_DATE_RE.exec(String(value ?? "").trim());
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return utc;
}

function soapFaultText(xml) {
  const raw = String(xml || "");
  if (!/<(?:\w+:)?Fault\b/i.test(raw)) return null;
  try {
    const root = parseXml(raw);
    const body = child(root, "Body") || root;
    const fault = child(body, "Fault") || firstDescendant(root, "Fault");
    if (!fault) return "";
    return textContent(firstDescendant(fault, "faultstring") || firstDescendant(fault, "Text") || fault).trim().slice(0, 300);
  } catch {
    const m = /<(?:\w+:)?faultstring\b[^>]*>([^<]{0,300})/i.exec(raw);
    return m ? m[1].trim() : "";
  }
}

function classifySoapFault(reason, status) {
  const text = String(reason || "").trim();
  if (/access denied|apikey/i.test(text)) {
    return new ImmoweltError("immowelt_access_denied", "Immowelt hat den API-Schlüssel abgelehnt.", status != null ? { status } : {});
  }
  if (KNOWN_DEPRECATION_RE.test(text)) {
    return new ImmoweltError("immowelt_method_deprecated", "GetListCustomerProjects is deprecated and no longer served.", status != null ? { status } : {});
  }
  // Unknown raw server fault details never leave this function.
  return new ImmoweltError("immowelt_soap_fault", "Immowelt meldet einen SOAP-Fehler.", status != null ? { status } : {});
}

/**
 * One SOAP POST with timeout, bounded size and retries (exponential backoff + jitter).
 * Auth failures, 4xx and recognized deprecation faults are never retried.
 */
export async function soapCall(url, action, envelope, opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = 30_000,
    retries = 3,
    backoffMs = 1_500,
    maxBytes = 20 * 1024 * 1024,
    sleepImpl = sleep,
    onRetry = null,
  } = opts;
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const wait = Math.round(backoffMs * 3 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      if (onRetry) onRetry({ attempt, wait, code: lastErr?.code });
      await sleepImpl(wait);
    }
    try {
      return await soapOnce(url, action, envelope, { fetchImpl, timeoutMs, maxBytes });
    } catch (err) {
      lastErr = err;
      if (!isRetryable(err)) throw err;
    }
  }
  lastErr.attempts = retries + 1;
  throw lastErr;
}

async function soapOnce(url, action, envelope, { fetchImpl, timeoutMs, maxBytes }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "text/xml; charset=utf-8", SOAPAction: `"${action}"`, Accept: "text/xml" },
      body: envelope,
      redirect: "error",
      signal: controller.signal,
    });
    text = await res.text();
  } catch (err) {
    if (err?.name === "AbortError" || controller.signal.aborted) {
      throw new ImmoweltError("immowelt_timeout", `Immowelt-API antwortete nicht innerhalb von ${Math.round(timeoutMs / 1000)} s.`);
    }
    // Deliberately no err.message passthrough for the body: only the transport reason.
    throw new ImmoweltError("immowelt_network", `Immowelt-API nicht erreichbar (${String(err?.cause?.code || err?.code || err?.name || "Netzwerkfehler")}).`);
  } finally {
    clearTimeout(timer);
  }
  if (text.length > maxBytes) throw new ImmoweltError("immowelt_response_too_large", "Immowelt-Antwort überschreitet die Größenbegrenzung.");

  // Parse SOAP faults BEFORE falling back to generic HTTP status errors (HTTP 500 and HTTP 200).
  const faultReason = soapFaultText(text);
  if (faultReason != null) throw classifySoapFault(faultReason, res.status);

  // Only where the API itself speaks (error status, Status element) – never inside offer texts.
  const voice = !res.ok ? text.slice(0, 20000) : (text.match(/<(?:\w+:)?Status\b[^>]*>[^<]{0,200}/gi) || []).join(" ");
  const denied = /Access denied|ApiKey[^<]{0,40}(invalid|ungültig)|Unauthori[sz]ed/i.test(voice);
  if (res.status === 401 || res.status === 403 || denied) {
    throw new ImmoweltError("immowelt_access_denied", "Immowelt hat den API-Schlüssel abgelehnt.", { status: res.status });
  }
  if (res.status === 429) throw new ImmoweltError("immowelt_throttled", "Immowelt-API drosselt Anfragen (HTTP 429).", { status: 429 });
  if (res.status >= 500) {
    throw new ImmoweltError("immowelt_http_5xx", `Immowelt-API antwortete mit HTTP ${res.status}.`, { status: res.status });
  }
  if (!res.ok) throw new ImmoweltError("immowelt_http_error", `Immowelt-API antwortete mit HTTP ${res.status}.`, { status: res.status });
  if (!/<\/(?:\w+:)?Envelope>\s*$/i.test(text.slice(-200))) {
    throw new ImmoweltError("immowelt_truncated", "Immowelt-Antwort ist unvollständig (SOAP-Envelope nicht geschlossen).");
  }
  return text;
}

function parseSoap(xml) {
  let root;
  try {
    root = parseXml(xml);
  } catch (err) {
    if (err instanceof XmlError) throw new ImmoweltError("immowelt_invalid_xml", err.message);
    throw err;
  }
  if (root.lname !== "envelope") throw new ImmoweltError("immowelt_invalid_xml", "Antwort ist kein SOAP-Envelope.");
  const body = child(root, "Body");
  if (!body) throw new ImmoweltError("immowelt_invalid_xml", "SOAP-Body fehlt.");
  const fault = child(body, "Fault");
  if (fault) {
    const reason = textContent(firstDescendant(fault, "faultstring") || firstDescendant(fault, "Text") || fault).trim().slice(0, 300);
    throw classifySoapFault(reason);
  }
  return body;
}

/** An element whose content is an XML document given as escaped text → parsed element. */
function embeddedDocument(node, expectedRoot) {
  if (!node) return null;
  const direct = elements(node).find((c) => c.lname === expectedRoot.toLowerCase());
  if (direct) return direct;
  const text = textContent(node).trim();
  if (!text) return null;
  if (!text.startsWith("<")) throw new ImmoweltError("immowelt_invalid_xml", `<${node.local}> enthält kein XML.`);
  try {
    const root = parseXml(text);
    if (root.lname === expectedRoot.toLowerCase()) return root;
    return firstDescendant(root, expectedRoot) || root;
  } catch (err) {
    if (err instanceof XmlError) throw new ImmoweltError("immowelt_invalid_xml", `<${node.local}>: ${err.message}`);
    throw err;
  }
}

function intOrNull(node) {
  const t = textContent(node).trim();
  return /^\d+$/.test(t) ? Number(t) : null;
}

function listResultNode(body, method) {
  const responseName = `${method}Response`;
  const resultName = `${method}Result`;
  const response = firstDescendant(body, responseName);
  const result = response ? firstDescendant(response, resultName) : null;
  if (!response || !result) {
    const other = ["GetListCustomerProjects", "GetListCustomerProjectsV2", "GetListWithSort", "GetListWithSortV2", "GetListByEstateGuids", "GetList"]
      .filter((name) => name !== method)
      .find((name) => firstDescendant(body, `${name}Response`) || firstDescendant(body, `${name}Result`));
    if (other) {
      throw new ImmoweltError("immowelt_list_wrapper", `Listenantwort gehört zu ${other}, erwartet wurde ${method}.`);
    }
    throw new ImmoweltError("immowelt_list_wrapper", `Listenantwort ohne ${responseName}/${resultName}.`);
  }
  return result;
}

function parsePropertyList(result) {
  const status = textContent(firstDescendant(result, "Status")).trim();
  if (!status) throw new ImmoweltError("immowelt_list_status", "Listenantwort ohne Status.");
  if (status !== "OK" && status !== "NoData") {
    throw new ImmoweltError("immowelt_list_status", `Immowelt-Listenabruf fehlgeschlagen (Status ${status}).`, { statusName: status });
  }
  const totalCount = intOrNull(firstDescendant(result, "TotalCount"));
  const pageSize = intOrNull(firstDescendant(result, "PageSize"));
  const currentPage = intOrNull(firstDescendant(result, "CurrentPage"));

  const listNode = firstDescendant(result, "EstatePropertyList");
  let propNodes = [];
  if (listNode) {
    propNodes = descendants(listNode, "EstateProperty");
    if (!propNodes.length && textContent(listNode).trim().startsWith("<")) {
      const inner = embeddedDocument(listNode, "EstatePropertyList");
      propNodes = inner ? (inner.lname === "estateproperty" ? [inner] : descendants(inner, "EstateProperty")) : [];
    }
  }

  const properties = propNodes.map((node, index) => {
    const estateId = normalizeEstateId(attr(node, "id"));
    const guid = normalizeGuid(attr(node, "guid"));
    const onlineId = normalizeOnlineId(attr(node, "onlineID"));
    if (!estateId || !guid || !onlineId) {
      throw new ImmoweltError(
        "immowelt_list_parse",
        `Listeneintrag ${index + 1} ohne gültige Kennungen (id=${estateId ? "ok" : "fehlt"}, guid=${guid ? "ok" : "fehlt"}, onlineID=${onlineId ? "ok" : "fehlt"}).`
      );
    }
    const fields = {};
    for (const c of elements(node)) {
      const entry = { text: textContent(c).trim(), attrs: attributes(c) };
      if (fields[c.lname] === undefined) fields[c.lname] = entry;
      else fields[c.lname] = [].concat(fields[c.lname], entry);
    }
    return { estateId, guid, onlineId, attrs: attributes(node), fields };
  });

  if (totalCount == null) throw new ImmoweltError("immowelt_list_no_totalcount", "Listenantwort ohne TotalCount – Vollständigkeit nicht prüfbar.");
  if (status === "NoData" && (totalCount !== 0 || properties.length)) {
    throw new ImmoweltError("immowelt_list_status", "Status NoData, aber Einträge/TotalCount > 0 – widersprüchliche Antwort.");
  }
  return { status, totalCount, pageSize, currentPage, properties };
}

/**
 * Parse one page of GetListWithSortV2.
 * Strict: a property without the three valid ids fails the whole page (never dropped silently).
 * Wrappers of any other list method are rejected.
 */
export function parseListResponse(xml, { method = LIST_METHOD } = {}) {
  const body = parseSoap(xml);
  const result = listResultNode(body, method);
  return parsePropertyList(result);
}

export function parseByGuidsResponse(xml) {
  return parseListResponse(xml, { method: BY_GUIDS_METHOD });
}

/** Parse GetEstateExposeByEstateGuid → the <expose> element (XmlExpose is XML inside a string). */
export function parseExposeResponse(xml) {
  const body = parseSoap(xml);
  const response = firstDescendant(body, "GetEstateExposeByEstateGuidResponse");
  const result = response ? firstDescendant(response, "GetEstateExposeByEstateGuidResult") : null;
  if (!response || !result) {
    throw new ImmoweltError("immowelt_expose_wrapper", "Exposé-Antwort ohne GetEstateExposeByEstateGuidResponse/GetEstateExposeByEstateGuidResult.");
  }
  const status = textContent(firstDescendant(result, "Status")).trim();
  if (status !== "OK") {
    throw new ImmoweltError("immowelt_expose_status", `Immowelt-Exposé nicht lieferbar (Status ${status || "fehlt"}).`, { statusName: status || null });
  }
  const holder = firstDescendant(result, "XmlExpose");
  const expose = embeddedDocument(holder, "expose");
  if (!expose || expose.lname !== "expose") throw new ImmoweltError("immowelt_expose_empty", "Exposé-Antwort ohne <expose>-Inhalt.");
  if (!child(expose, "estate")) throw new ImmoweltError("immowelt_expose_empty", "Exposé ohne <estate>.");
  return { status, expose };
}

/**
 * Complete inventory for one GeoID. Proof of completeness:
 *   - every page has Status OK and the same TotalCount
 *   - pages are read until the number of UNIQUE offers equals TotalCount
 *   - an empty or short page before that point, or a repeated offer, means the list moved
 *     while we were reading → the whole inventory is re-read; it never yields a partial result.
 */
export async function fetchInventory(apiKey, opts = {}) {
  const { geoId = 108, pageSize = 50, sort = "createdatedesc", maxAttempts = 3, hardPageCap = 200, call = soapCall, soap = {}, onPage = null } = opts;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const pages = [];
      const byGuid = new Map();
      let total = null;
      for (let page = 1; page <= hardPageCap; page++) {
        const xml = await call(ESTATE_SERVICE_URL, ACTION_LIST, buildListEnvelope(apiKey, { geoId, page, pageSize, sort, useBigImage: false }), soap);
        const parsed = parseListResponse(xml);
        pages.push({ page, xml, count: parsed.properties.length, totalCount: parsed.totalCount });
        if (onPage) onPage({ geoId, page, count: parsed.properties.length, totalCount: parsed.totalCount });
        if (total == null) total = parsed.totalCount;
        else if (parsed.totalCount !== total) {
          throw new ImmoweltError("immowelt_list_unstable", `TotalCount änderte sich während des Abrufs (${total} → ${parsed.totalCount}).`);
        }
        if (parsed.currentPage != null && parsed.currentPage !== page) {
          throw new ImmoweltError("immowelt_list_unstable", `Angeforderte Seite ${page}, geliefert wurde Seite ${parsed.currentPage}.`);
        }
        for (const p of parsed.properties) {
          if (byGuid.has(p.guid)) throw new ImmoweltError("immowelt_list_unstable", `Angebot ${p.onlineId} mehrfach in der Liste (Seitenwechsel während des Abrufs).`);
          byGuid.set(p.guid, p);
        }
        if (byGuid.size > total) throw new ImmoweltError("immowelt_list_unstable", `Mehr Angebote (${byGuid.size}) als TotalCount (${total}).`);
        if (byGuid.size === total) break;
        if (!parsed.properties.length) {
          throw new ImmoweltError("immowelt_list_missing_page", `Seite ${page} ist leer, obwohl erst ${byGuid.size} von ${total} Angeboten gelesen wurden.`);
        }
        if (page === hardPageCap) throw new ImmoweltError("immowelt_list_missing_page", `Seitenlimit erreicht (${byGuid.size} von ${total}).`);
      }
      if (byGuid.size !== total) throw new ImmoweltError("immowelt_list_missing_page", `Nur ${byGuid.size} von ${total} Angeboten gelesen.`);
      const properties = [...byGuid.values()];
      const dup = (key) => properties.length !== new Set(properties.map((p) => p[key])).size;
      if (dup("onlineId") || dup("estateId")) throw new ImmoweltError("immowelt_list_parse", "Doppelte Online-ID oder Objekt-ID in der Liste.");
      return { geoId, totalCount: total, properties, pages, attempts: attempt };
    } catch (err) {
      lastErr = err;
      const transient = err instanceof ImmoweltError && (err.code === "immowelt_list_unstable" || err.code === "immowelt_list_missing_page");
      if (!transient || attempt === maxAttempts) throw err;
    }
  }
  throw lastErr;
}

export async function fetchExpose(apiKey, guid, opts = {}) {
  const { call = soapCall, soap = {} } = opts;
  const xml = await call(ESTATE_EXPOSE_URL, ACTION_EXPOSE, buildExposeEnvelope(apiKey, guid), soap);
  const { expose } = parseExposeResponse(xml);
  return { xml, expose };
}

export { childrenNamed };
