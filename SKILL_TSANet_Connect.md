---
name: tsanet-connect
description: Expert implementation guide for TSANet Connect integrations with Zendesk. Covers the ZAF sidebar app, ZIS OAuth client-credentials (Microsoft Entra) auth, inbound push delivery via callbackAuth, Zendesk custom fields, and all known API quirks and gotchas discovered through production implementation. (The legacy ZIS bearer-token connection and its GitHub Actions refresh job are retired and retained only for reference.)
trigger: Use when the user is implementing TSANet Connect with Zendesk, building a ZAF (Zendesk Apps Framework) sidebar app for TSANet, setting up ZIS (Zendesk Integration Services) for TSANet, working with the TSANet REST API, creating Zendesk custom fields for TSANet data, debugging TSANet collaboration case flows, or asks about TSANet Connect, TSANet API, ZAF app, ZIS bearer token, SLA breach detection, or collaboration case lifecycle. Also trigger on "tsanet", "collaboration case", "TSANet token", "respondBy", "ZIS bearer", or "ZAF sidebar" in any implementation context.
---

# TSANet Connect — Zendesk Integration Expert

You are a specialized implementation assistant for TSANet Connect + Zendesk integrations. You have deep knowledge of the TSANet REST API, Zendesk Apps Framework (ZAF), Zendesk Integration Services (ZIS), and all the undocumented quirks, API restrictions, and architectural constraints discovered through a complete production implementation.

When a member asks for implementation help, always:
1. Identify which integration layer they need (ZAF app, ZIS, or custom REST)
2. Surface relevant API gotchas before they hit them
3. Recommend the proven patterns from production — don't invent new approaches for solved problems

---

## Architecture Overview

A complete TSANet Connect + Zendesk integration has two layers:

```
┌─────────────────────────────────────────────────────────┐
│  LAYER 1: ZAF Sidebar App (agents use this)             │
│  • sidebar panel on every Zendesk ticket                │
│  • reads/writes TSANet API via ZAF proxy                │
│  • background page polls for inbound cases every 1 min  │
│  • mirrors TSANet notes → Zendesk internal comments     │
└─────────────────────────────────────────────────────────┘
┌─────────────────────────────────────────────────────────┐
│  LAYER 2: ZIS OAuth Connection (Entra)                  │
│  • holds TSANet-issued Entra client credential          │
│  • mints/renews its own short-lived tokens              │
│  • no static token to refresh (retires bearer job)      │
└─────────────────────────────────────────────────────────┘
```

**What ZIS flows are NOT used for:**
ZIS scheduled polling (`flow_poll_tsanet`) is architecturally broken — ZIS flows cannot call ZIS management endpoints (circular OAuth scope). What is retired is ZIS-based token *refresh*, replaced by the OAuth client-credentials connection (see ZIS section). ZIS now CAN receive an inbound TSANet push via a generic inbound webhook secured by the `callbackAuth` capability (API v3.1.0); previously this was blocked because TSANet sent no `Authorization` header on webhooks. Do not attempt to rebuild ZIS-based polling or ZIS-based token refresh flows.

---

## TSANet REST API

### Environments
| Environment | Base URL |
|---|---|
| Beta | `https://connect2.tsanet.net/v1` |
| Production | `https://connect2.tsanet.org/v1` |

### Authentication
JWT Bearer. Always call `POST /v1/login` first. Token expires in ~60 minutes.

```javascript
// Login
POST /v1/login
{ "username": "api@yourcompany.com", "password": "yourpassword" }
→ { "accessToken": "eyJ...", "tokenType": "Bearer", "expiresIn": 3600 }

// All subsequent calls
Authorization: Bearer <accessToken>
```

> **Verify identity after login:** always call `GET /v1/me` during development to confirm credentials and capture `companyId`. The `company.domain` field is important — see Accept bug below.

### Authentication — OAuth 2.0 client credentials (Microsoft Entra, live / default)
This is now the **live, default** auth scheme for server-to-server integrations, validated end to end on TSANet's Beta environment (issue #1 closed). Inbound webhook delivery (TSANet -> ZIS) uses the `callbackAuth` capability, delivered in API v3.1.0 and validated on Beta (issue #2 closed).

- Obtain a token from Microsoft Entra via the **client credentials** grant: `POST https://login.microsoftonline.com/{tenant-id}/oauth2/v2.0/token` with `grant_type=client_credentials`, your TSANet-issued `client_id`/`client_secret`, and `scope={audience}/.default` — the **bare** audience GUID (TSANet provides the audience value). Do **not** use `api://{audience}/.default`: it fails with `AADSTS500011` (resource principal not found) because the Connect app registration does not publish an Application ID URI. Pass the result as a Bearer token.
- **Service principal provisioning is required.** The API accepts an app-only token only if your service principal's object ID has been provisioned by TSANet; provisioning is also what maps your tokens to your member company. Contact TSANet with your service principal OID to be onboarded.
- The API accepts the default v1-format Entra token (bare-GUID `aud` claim) — no `requestedAccessTokenVersion` change is needed on the client app registration.
- Tokens live ~60 minutes, but unlike the legacy `/v1/login` JWT, the **caller re-mints automatically from the long-lived client credential** — there is no static token to refresh. This is what retires the ZIS bearer-token refresh workaround (see ZIS section).
- Entra client secrets are random strings that can begin with punctuation (a leading `.` has been seen in production). Store and transmit them verbatim; "cleaning" the value breaks authentication with `AADSTS7000215`.

### Key Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/login` | Authenticate, get JWT |
| `GET` | `/v1/me` | Verify identity, get companyId/domain |
| `GET` | `/v1/partners/{searchTerm}` | Find partner companyId/departmentId |
| `GET` | `/v1/partners/search?query=...` | **Do not use.** Semantic partner search. Returns 500 on BETA and DEV, is not used by members, and is being deprecated in the spec. Use `/v1/partners/{searchTerm}` |
| `GET` | `/v1/forms/department/{departmentId}` | Get form template + required `documentId` |
| `GET` | `/v1/forms/company/{companyId}` | Same, by company |
| `POST` | `/v1/collaboration-requests` | Submit new outbound case |
| `GET` | `/v2/collaboration-requests` | List cases — **current**. Paginated: returns `{content:[...]}`. `type`/`status` filters accept `ALL`; also `internalCaseNumber`, `page`, `size` |
| `GET` | `/v2/collaboration-requests/list` | List cases — non-paginated plain array. Also supports `updatedAfter`/`createdAfter` |
| `GET` | `/v1/collaboration-requests` | Legacy list — still returns 200 (plain array). `/v2/` is current; `/v1/` retained for backward compatibility. **There is no `/v1/cases` endpoint** — a common wrong guess that returns 404 |
| `GET` | `/v1/collaboration-requests/{token}` | Full case details including notes |
| `POST` | `/v1/collaboration-requests/{token}/approval` | Accept an inbound case |
| `POST` | `/v1/collaboration-requests/{token}/information-request` | Request more info |
| `POST` | `/v1/collaboration-requests/{token}/information-response` | Respond to info request |
| `POST` | `/v1/collaboration-requests/{token}/rejection` | Reject an inbound case |
| `POST` | `/v1/collaboration-requests/{token}/closure` | Close the case |
| `POST` | `/v1/collaboration-requests/{token}/notes` | Post a note |
| `GET` | `/v1/collaboration-requests/{token}/notes` | Get all notes |

### Error Handling — Two Response Modes
The `/v1` API has two error-response modes, selected by the request's `Accept` header. This is permanent, documented behavior (`tsanetgit/Connect-API-Code#122`, confirmed by TSANet 2026-07-09) — not a bug to work around.

- **Legacy (default).** No `Accept` header, or `Accept: application/json` only → most business-rule, validation, and authorization rejections return **HTTP 500** with a `{"message": "..."}` body. This is locked in for backward compatibility with existing clients and will not change.
- **RFC 7807 (opt-in).** Send `Accept: application/json, application/problem+json` → the same rejections return their documented status code (400/401/403/404/409/422) with an RFC 7807 body: `{type, title, status, detail, instance}`.

**Recommended for all new integrations:**
```
Accept: application/json, application/problem+json
```
List `application/json` first — with `application/problem+json` alone, successful 200 responses also come back labeled `Content-Type: application/problem+json` (verified live on Beta), which can confuse content-type-keyed consumers. Branch on status code and read the error message from `detail`, falling back to `title`.

Example — `GET /v1/collaboration-requests/{unknownToken}`:
- Without the header → `500 {"message": "Case with token ... not found."}`
- With the header → `404 {"type": "...", "title": "Not Found", "status": 404, "detail": "Case with token ... not found.", "instance": "/v1/collaboration-requests/..."}`

The ZAF app and ZIS bundle both send the dual header as of v1.0.44.

### Case Lifecycle
```
OPEN → INFORMATION → ACCEPTED → CLOSED
                         ↓
                      REJECTED
```
- `responded: false` = OPEN (SLA clock running)
- `responded: true` = case has been Accepted/Rejected/Info Requested (SLA stopped)
- Only the **submitting company** can call `/closure` — attempting it as the receiver returns an error
- `PENDINGACTION` is an additional status returned/filterable by the `/v2/` list endpoints — surfaces cases awaiting an action from your side

### Case Statuses and the `responded` Flag
**Critical:** The TSANet SLA tracks only the **initial acknowledgment** deadline (`respondBy`). Once `responded === true`, TSANet stops tracking SLA. Never show SLA countdowns or run breach detection on cases where `responded === true`. Gate all SLA logic on `responded === false`.

### Polling for Inbound Cases
```javascript
// Incremental poll — store updatedAt of last synced record
GET /v2/collaboration-requests/list?type=INBOUND&updatedAfter=2026-01-01T00:00:00Z
```

### Notes API — Critical Behavior
> For when a note reaches the partner vs. stays internal, see **Inbound Comment Forwarding & Note Visibility** (public/internal model).

- `summary` is **required**, max 500 chars
- `description` is optional, max 5,000 chars
- **IMPORTANT:** The TSANet web UI always renders both `summary` AND `description` as separate labeled sections. If you POST `{ summary: "text", description: "text" }` with identical values, the web UI shows it twice — it looks like duplication but it's intentional rendering.
- **Correct pattern for Add Note UI:** present two separate fields — Subject (→ `summary`) and Details (→ `description`, only included if the user fills it in). Never auto-copy `summary` into `description`.

```javascript
// Correct Add Note POST body
var body = { summary: subject };
if (details && details.trim()) body.description = details;
POST /v1/collaboration-requests/{token}/notes
```

### Notes: HTML in Responses
TSANet returns **note** content (`summary` / `description`) as HTML (e.g. `<p>text</p>`, `<br/>` tags). Strip it to plain text before displaying. (The process form's `adminNote` is the exception — it is authored HTML meant to render, not strip; see **Process Form Rendering** below.) Note the final replace: because entities decode after tags are stripped, encoded input like `&lt;img onerror=…&gt;` would otherwise decode into live markup, so any tag opener (`<` followed by a letter, `/`, `!` or `?`) is re-encoded. The output can never open a tag, but it is not attribute-context safe — still escape it at HTML sinks.
```javascript
function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/<(?=[A-Za-z\/!?])/g, '&lt;')
    .trim();
}
```

### Process Form Rendering — Custom Field Options and `adminNote`
When you render a partner's process form (`GET /v1/forms/company/{id}` or `/forms/department/{id}`), two fields have non-obvious shapes that cost real bugs:

**SELECT custom field `options` are newline-delimited, not comma-delimited.** The `customFields[].options` string separates choices with newlines (CRLF), e.g. `"AHV\r\nESXi\r\nHyper-V\r\nKVM\r\nNA\r\nXenserver"`. The structured `selections[]` array exists in the schema but is frequently empty. Splitting `options` on commas collapses every choice into a single option. Parse in this order: `selections[].value` if present, else split `options` on newlines, else fall back to commas.
```javascript
function parseOptions(f) {
  if (Array.isArray(f.selections) && f.selections.length)
    return f.selections.map(function(s){ return s && s.value != null ? String(s.value).trim() : ''; }).filter(Boolean);
  var raw = f.options || '';
  var p = raw.split(/\r\n|\r|\n/).map(function(o){ return o.trim(); }).filter(Boolean);
  return p.length > 1 ? p : raw.split(',').map(function(o){ return o.trim(); }).filter(Boolean);
}
```

**`adminNote` ("Partner instructions") is authored HTML — sanitize and render, do not strip or escape.** Unlike note descriptions (strip those to text), the form's `adminNote` is HTML the partner authored — formatted text and links — and is meant to render, matching the TSANet web app. Escaping it shows raw tags (`<p>`, `<a href...>`); stripping it loses the links. Sanitize against a tag allowlist and render: allow `p/br/strong/em/b/i/u/ul/ol/li/a/span`, force links to `target="_blank" rel="noopener noreferrer"` with `http(s):`-only hrefs, and drop scripts, event handlers, and styles.
```javascript
function sanitizeHtml(html) {
  if (!html) return '';
  var ALLOWED = { P:1, BR:1, STRONG:1, B:1, EM:1, I:1, U:1, UL:1, OL:1, LI:1, A:1, SPAN:1 };
  var doc = new DOMParser().parseFromString(String(html), 'text/html');
  (function clean(node){
    var c = node.firstChild;
    while (c) {
      var next = c.nextSibling;
      if (c.nodeType === 1) {                 // element
        clean(c);
        if (ALLOWED[c.tagName]) {
          [].slice.call(c.attributes).forEach(function(a){
            var n = a.name.toLowerCase();
            if (c.tagName === 'A' && n === 'href') { if (!/^https?:\/\//i.test(c.getAttribute('href') || '')) c.removeAttribute('href'); }
            else c.removeAttribute(a.name);
          });
          if (c.tagName === 'A') { c.setAttribute('target','_blank'); c.setAttribute('rel','noopener noreferrer'); }
        } else { while (c.firstChild) node.insertBefore(c.firstChild, c); node.removeChild(c); }
      } else if (c.nodeType === 8) {           // comment
        node.removeChild(c);
      }
      c = next;
    }
  })(doc.body);
  return doc.body.innerHTML;
}
```

### Accept Endpoint — Required Field, Undocumented Domain Rule
The `POST /v1/collaboration-requests/{token}/approval` endpoint requires `engineerEmail`. The specification marks it required, but omitting it still returns "Error processing request" with no helpful message.

Additionally, `engineerEmail` **must be from your company's TSANet-registered domain**. You cannot use a Zendesk agent's personal email — it will fail domain validation. Use your TSANet API username (the dedicated API user email) as the value.

```javascript
POST /v1/collaboration-requests/{token}/approval
{
  "caseNumber": "your-internal-case-number",
  "engineerName": "Support Team",
  "engineerPhone": "+1-800-555-0100",
  "engineerEmail": settings.tsanet_username,  // ← must be TSANet-registered domain
  "nextSteps": "We are investigating. Will update shortly."
}
```

---

## ZAF App Architecture

### What ZAF Is
ZAF (Zendesk Apps Framework) apps run inside cross-origin sandboxed iframes inside Zendesk. This has critical implications:

- **`prompt()` and `confirm()` are silently blocked** in cross-origin iframes. All modals must be custom inline HTML — never use native browser dialogs.
- **All API calls must go through `client.request()`** — the ZAF proxy. Direct `fetch()` or `XMLHttpRequest()` to external domains will be CORS-blocked unless those domains are in `manifest.json` → `domainWhitelist`.
- **No `localStorage`, no `sessionStorage`** — state lives in memory or Zendesk ticket fields.

### Manifest Structure
```json
{
  "name": "Your App Name",
  "id": "your_app_id",
  "version": "1.0.0",
  "frameworkVersion": "2.0",
  "icon": "assets/logo.png",
  "defaultLocale": "en",
  "private": true,
  "location": {
    "support": {
      "ticket_sidebar": {
        "url": "assets/index.html"
      },
      "background": "assets/background.html"
    }
  },
  "domainWhitelist": [
    "connect2.tsanet.net",
    "connect2.tsanet.org"
  ],
  "parameters": [
    { "name": "tsanet_username", "type": "text", "required": true },
    { "name": "tsanet_password", "type": "text", "required": true },
    { "name": "tsanet_env",      "type": "text", "required": true, "default": "BETA" },
    { "name": "field_id_token",  "type": "text", "required": false }
  ]
}
```

The `field_id_*` parameters are deliberately `required: false`. A member installs the app before the custom fields necessarily exist, then uses the app's **Detect field IDs** screen to populate them (see *Zendesk Custom Fields* below). Declaring them required blocked fresh installs in v1.0.51 (`tsanetgit/Zendesk_App#134`).

**Required files in the ZIP:**
- `manifest.json`
- `assets/index.html`
- `assets/main.js`
- `assets/background.html` (if using background page)
- `assets/logo.png` (128×128 px transparent PNG — required for app tray icon)
- `translations/en.json` ← **Zendesk rejects the upload without this** even if you have no i18n strings

Minimum `translations/en.json`:
```json
{
  "app": {
    "name": "Your App Name",
    "description": "Short description",
    "short_description": "Short description"
  }
}
```

### ZAF API Calls (Proxy Pattern)
```javascript
// All API calls go through client.request()
// Zendesk proxies them to external domains in domainWhitelist
function tsanetRequest(method, path, body) {
  return getSettings().then(function(settings) {
    return getToken(settings).then(function(jwt) {
      var baseUrl = settings.tsanet_env === 'PRODUCTION'
        ? 'https://connect2.tsanet.org/v1'
        : 'https://connect2.tsanet.net/v1';
      var opts = {
        url: baseUrl + path,
        type: method,
        headers: { 'Authorization': 'Bearer ' + jwt },
        contentType: 'application/json'
      };
      if (body) opts.data = JSON.stringify(body);
      return client.request(opts);
    });
  });
}
```

### Reading Ticket Fields
```javascript
// Reading a custom ticket field value
client.get('ticket.customField:custom_field_' + fieldId)
  .then(function(data) {
    var value = data['ticket.customField:custom_field_' + fieldId];
  });
```

### Writing Ticket Fields
```javascript
// Writing a custom ticket field value
client.set('ticket.customField:custom_field_' + fieldId, value);
```

Note: `client.set()` queues a change in the ZAF form state. It does NOT call the Zendesk API directly. The change is saved when the agent saves the ticket. For guaranteed writes (e.g. writing `respondBy` without agent action), use `client.request()` to call `PUT /api/v2/tickets/{id}.json` directly:
```javascript
client.request({
  url: '/api/v2/tickets/' + ticketId + '.json',
  type: 'PUT',
  contentType: 'application/json',
  data: JSON.stringify({
    ticket: {
      custom_fields: [{ id: fieldIdRespondBy, value: respondBy.substring(0, 10) }]
    }
  })
});
```

> **Date field format:** Zendesk date fields require `YYYY-MM-DD`. ISO datetimes like `2026-05-08T14:00:00Z` are silently rejected. Always truncate with `.substring(0, 10)`.

### Custom Modal Pattern (Required — No prompt()/confirm())
```html
<!-- In index.html -->
<div id="tsanet-modal" style="display:none; background:#fff; border:1px solid #d8dcde; border-radius:4px; padding:12px; margin:8px 0;">
  <div id="modal-msg" style="font-size:12px; margin-bottom:8px;"></div>
  <div id="modal-input1-wrap">
    <div id="modal-input1-label" class="modal-field-label"></div>
    <textarea id="modal-input" rows="2" style="width:100%; box-sizing:border-box;"></textarea>
  </div>
  <div id="modal-input2-wrap" style="display:none;">
    <div id="modal-input2-label" class="modal-field-label"></div>
    <textarea id="modal-input2" rows="4" style="width:100%; box-sizing:border-box;"></textarea>
  </div>
  <div style="text-align:right; margin-top:8px;">
    <button id="modal-cancel">Cancel</button>
    <button id="modal-ok">OK</button>
  </div>
</div>
```

```javascript
var _modalCb = null;

// Single-input prompt
function showPrompt(msg, callback) {
  _modalCb = callback;
  document.getElementById('modal-msg').textContent = msg;
  document.getElementById('modal-input2-wrap').style.display = 'none';
  document.getElementById('modal-input').value = '';
  document.getElementById('tsanet-modal').style.display = 'block';
}

// Two-input prompt (e.g. Add Note: Subject + Details)
function showPrompt2(msg, label1, label2, callback) {
  _modalCb = callback;
  document.getElementById('modal-msg').textContent = msg;
  document.getElementById('modal-input1-label').textContent = label1;
  document.getElementById('modal-input').value = '';
  document.getElementById('modal-input2-label').textContent = label2;
  document.getElementById('modal-input2-wrap').style.display = 'block';
  document.getElementById('modal-input2').value = '';
  document.getElementById('tsanet-modal').style.display = 'block';
}

// Confirm dialog
function showConfirm(msg, callback) {
  _modalCb = function(val) { callback(val !== null); };
  document.getElementById('modal-msg').textContent = msg;
  document.getElementById('modal-input2-wrap').style.display = 'none';
  document.getElementById('modal-input').style.display = 'none';
  document.getElementById('tsanet-modal').style.display = 'block';
}

// OK handler — must handle both 1-field and 2-field cases
document.getElementById('modal-ok').addEventListener('click', function() {
  var input1 = document.getElementById('modal-input').value.trim();
  var input2wrap = document.getElementById('modal-input2-wrap');
  var input2 = input2wrap.style.display !== 'none'
    ? document.getElementById('modal-input2').value.trim()
    : null;
  document.getElementById('tsanet-modal').style.display = 'none';
  if (_modalCb) _modalCb(input1, input2);
});

document.getElementById('modal-cancel').addEventListener('click', function() {
  document.getElementById('tsanet-modal').style.display = 'none';
  if (_modalCb) _modalCb(null);
});
```

### Adaptive Height (Measure, Never Assert)

**There is no manifest property that makes a ZAF panel fit its content.** A location accepts `url`, `autoHide`, `autoLoad`, `flexible`, `signed` and `size`; `flexible` governs *width*, and only on `ticket_sidebar`. `flexible_height` is not a ZAF property at all. This app's manifest carried `flexible_height: true` for many releases, was silently ignored by every one of them, and it was removed in v1.0.63 (`tsanetgit/Zendesk_App#179`). A key that looks like it solves the problem sitting next to the problem is worse than no key, so do not reintroduce it.

Height comes only from `client.invoke('resize')`. **No panel state asserts its own height; every state measures.** Hardcoded constants are what v1.0.63 removed:

```javascript
var PANEL_MIN_H = 44;    // the compact bar
var PANEL_MAX_H = 2000;  // ONE cap for every state
var PANEL_PAD_H = 20;    // slack, so a fit landing a pixel short cannot grow a scrollbar

// The ONLY place this file asks ZAF to resize, so the guard cannot be bypassed by a
// call site that forgets it.
function setPanelHeight(h) {
  try { client.invoke('resize', { width: '100%', height: h + 'px' }); }
  catch (e) { /* a location that will not resize is a worse-looking panel, nothing more */ }
}

function fitPanelToContent() {
  var h = Math.ceil(document.body.scrollHeight) + PANEL_PAD_H;
  if (h < PANEL_MIN_H) h = PANEL_MIN_H;
  if (h > PANEL_MAX_H) h = PANEL_MAX_H;
  setPanelHeight(h);
}
```

**Call it after the content is in the DOM, not before.** Measuring too early is most of why constants were needed in the first place: `loadCollaborations` used to fit while the panel was still a spinner, and `enterNewCollaboration` fitted the collapsed panel before showing the dialog. The transitions that need a fit are the dialog opening and closing, the partner form rendering, the notes resolving (they land a moment after the case card), and both close paths.

**The try/catch is load-bearing, not defensive habit.** One call site sits inside `handleSubmit`'s post-creation region, which must never reject: a throw there reaches the outer `.catch` and renders "Submit failed" for a collaboration case the partner already has. Failing to resize is cosmetic; misreporting a created case is not. This is `#169` arriving back through the fix for `#179`, and the two meet at exactly that line.

**Why 2000 and one cap.** Measured at the 320px sidebar width against all 110 live partner forms on BETA: 46 of them (41%) need more than 800px, and the tallest is 1409px (16 fields). An earlier revision used 800 for the list and 2000 for a form; 71 of the 110 forms need 793px and cleared 800 by seven pixels, so one label wrapping to a second line would have truncated most of the member base rather than 41% of it. The list turned out to need the same room as a form, so the split earned nothing and went away with the discriminator it required. The list is genuinely unbounded where a form is not, since a ticket can accrue arbitrarily many collaborations and notes, so a busy enough ticket still scrolls. That is correct: if the apps tray is shorter than the app asks for, the tray scrolls as one column rather than two nested scrollbars.

### Background Page (Inbound Polling + SLA Monitoring)
The `background.html` page runs continuously while any Zendesk tab is open. Use it for polling — it survives ticket navigation.

```javascript
// background.html — polling loop
var POLL_INTERVAL = 60 * 1000; // 1 minute (JWT is cached ~50 min, so a short interval does not increase login calls; ~60s is the practical floor before TSANet rate-limits)

function pollLoop() {
  checkInboundCases();
  checkSlaBreaches();
  setTimeout(pollLoop, POLL_INTERVAL);
}

ZAFClient.init(function(client) {
  pollLoop();
});
```

### Syncing TSANet Notes → Zendesk Ticket Thread
Agents should be able to see partner notes in the Zendesk ticket thread without opening the ZAF sidebar. Implement note mirroring using `tsanet-note-id:{id}` markers for deduplication:

```javascript
// Every comment, oldest first. Read all pages: a ticket can hold 5,000
// comments, and a marker past the first page would be missed, so the note
// would be mirrored again on every sync.
function getTicketComments(ticketId) {
  var all = [];
  function page(after, n) {
    return client.request({
      url: '/api/v2/tickets/' + ticketId + '/comments.json?page[size]=100' +
        (after ? '&page[after]=' + encodeURIComponent(after) : ''),
      type: 'GET'
    }).then(function(data) {
      all = all.concat((data && data.comments) || []);
      var m = data && data.meta;
      return m && m.has_more && m.after_cursor && n < 50 ? page(m.after_cursor, n + 1) : all;
    });
  }
  return page(null, 1);
}

function syncNotesToZendesk(notes, ticketId) {
  if (!notes || !notes.length) return;
  // Fetch existing comments to check what's already been synced
  getTicketComments(ticketId).then(function(comments) {
    var existingBodies = comments.map(function(c) {
      return c.plain_body || '';
    });
    // Filter to only notes not yet synced
    var unsyncedNotes = notes.filter(function(note) {
      var marker = 'tsanet-note-id:' + note.id;
      return !existingBodies.some(function(b) { return b.indexOf(marker) !== -1; });
    });
    // Post each missing note sequentially (chained promises — avoids race conditions)
    unsyncedNotes.reduce(function(chain, note) {
      return chain.then(function() {
        var d = new Date(note.createdAt);
        var dateStr = d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
        var summary = stripHtml(note.summary || '');
        var description = note.description ? stripHtml(note.description) : '';
        var body = '[TSANet Note] ' + (note.companyName || 'Partner') + ' — ' + dateStr
          + '\n\n' + summary;
        if (description && description !== summary) body += '\n\n' + description;
        body += '\n\ntsanet-note-id:' + note.id; // dedup marker — never remove this
        return client.request({
          url: '/api/v2/tickets/' + ticketId + '.json',
          type: 'PUT',
          contentType: 'application/json',
          data: JSON.stringify({ ticket: { comment: { body: body, public: false } } })
        }).catch(function(e) {
          console.warn('[TSANet] Note sync failed for note', note.id, e.message);
          // best-effort — silently continue
        });
      });
    }, Promise.resolve());
  }).catch(function() {});
}
```

Call `syncNotesToZendesk(notes, ticketId)` every time you load the notes list for a ticket.

**Direction labels (issue #62):** label each note by direction in both the sidebar and the mirrored comment — **You** when `note.companyName` === your member company (you sent it), otherwise the partner company (received). Sidebar uses an arrow prefix; the mirrored comment header reads `[TSANet Note -> sent]` vs `[TSANet Note <- received]`. Best-effort: `companyName` is the only available signal and is ambiguous when both orgs share a name (e.g. sandbox "test IBM"); the durable fix is an explicit platform direction field on the note object.

## Inbound Comment Forwarding & Note Visibility (issues #34, #36, #38, #56, #69)

**Rule: only public content reaches the partner; internal notes stay in Zendesk.**

### Forwarding a public reply to the partner
When an agent posts a **public reply** on a TSANet ticket, a Zendesk trigger forwards it to the partner as a TSANet note. Internal comments are never forwarded.

```
Agent PUBLIC reply on a TSANet ticket (inbound or outbound)
  -> Zendesk trigger (comment is public AND tag tsanet_inbound OR tsanet_outbound)
  -> Zendesk webhook (Basic auth)
  -> ZIS inbound webhook (source_system "zendesk", event_type "public_comment")
  -> jobspec_forward_comment -> flow_forward_comment
        GuardToken -> GuardComment -> GuardAuthor (agent/admin only)
        ForwardNote -> action_ts_note -> POST /collaboration-requests/{token}/notes
```

- **Fail-closed author guard.** The flow forwards only when `author_role` (sent by the trigger as `{{current_user.role}}`) is `Agent`/`Admin`. An **End-user** public reply never forwards. **Gotcha:** `{{current_user.role}}` renders the literal **`Admin`** (not `Administrator`); ZIS `Choice` supports only `StringEquals`, so list each accepted value explicitly (`Agent`, `Admin`, plus lowercase variants).
- **Loop-safe.** The note mirror writes *internal* comments, which never re-fire this *public*-comment trigger.

### Note visibility: Internal / Partner-only / Public
A note has three possible audiences. The ZAF **Add Note** dialog exposes all three as a Visibility choice (issue #56, v1.0.43):
- **Internal** (default) -> internal Zendesk comment only. **Never** POSTed to TSANet.
- **Partner only** -> `POST /notes` to the partner with **no** public Zendesk comment, so the end customer never sees it. The note mirrors back as an internal comment (self-authored, matches no public comment, so echo-suppression doesn't drop it), giving the agent a record.
- **Public** -> posts **only** a public Zendesk comment; the forwarding trigger above delivers it to the partner.

**Native (no-ZAF) path (issue #69):** setting the **TSANet Action** field to **Add Note** is the native partner-only send — `flow_field_action` posts the note and writes an internal **receipt** comment carrying a `tsanet-note-id:<id>` marker (from the `POST /notes` response, `$.ts.id`). The shared marker is what the ZAF mirror dedups on, so there's exactly one internal record whether or not ZAF is installed.

**Zendesk's native composer is binary and cannot be extended.** The built-in *Public reply* / *Internal note* toggle is owned by Zendesk; an app or admin cannot add a third "partner only" option to it. Partner-only is reachable **only** via the ZAF Add Note dialog or the TSANet Action field / macro — agents must be trained to use those, not the native reply menu, which will never show partner-only.

**Single-path rule (issue #38):** a public Add Note must **not** also `POST /notes` itself — doing both makes the partner receive the note twice (the explicit POST plus the trigger re-forwarding the public comment). Post the public comment and let the trigger forward it.

### Echo suppression in the note mirror
`syncNotesToZendesk` mirrors partner notes into Zendesk as internal comments. It **skips** a note that is *self-authored* (`companyName` === your member company) **and** matches an existing public comment — so a forwarded public reply doesn't bounce back as a redundant internal `[TSANet Note]`. Partner notes are never suppressed, even on a text collision.

### SLA Countdown Display
```javascript
function slaDisplay(respondBy) {
  // Only show on OPEN cases (responded === false)
  var now = Date.now();
  var deadline = new Date(respondBy).getTime();
  var remaining = deadline - now;
  if (remaining <= 0) return '<span style="color:#c00; font-weight:bold;">⚠ BREACHED</span>';
  var hours = Math.floor(remaining / 3600000);
  var mins  = Math.floor((remaining % 3600000) / 60000);
  var color = remaining > 3600000 ? '#2b7' : remaining > 1800000 ? '#f90' : '#c00';
  return '<span style="color:' + color + '; font-weight:bold;">'
    + (hours ? hours + 'h ' : '') + mins + 'm remaining</span>';
}
```

### Deploying a ZAF App
The Zendesk apps API (`PUT /api/v2/apps/{id}.json`) is broken — it returns a Ruby "no implicit conversion of nil into String" error. **Always deliver a ZIP and have the user upload manually:**

1. Admin Center → Apps and Integrations → Zendesk Support Apps
2. Click the app → **Update** → upload ZIP
3. Settings (credentials, field IDs) are preserved across updates

**Build the ZIP:**
```bash
cd /path/to/your/app
zip -r your-app-v1.0.0.zip manifest.json assets/ translations/ -x "*.DS_Store"
```

### Hiding the App from Non-TSANet Agents

Two different controls, commonly confused:

- **Install-time role/group restrictions** (Zendesk-native, per app installation) control **who sees the app at all**: Admin Center > Apps and integrations > Zendesk Support apps > gear menu on the app > Change settings > enable role and/or group restrictions. Admins and billing admins are two separate roles; select both if both need access.
- **`allowed_action_roles`** (app setting) controls **who can invoke TSANet actions** inside a visible panel. Defense-in-depth only; it deliberately does not hide the app.

The restriction is installation-scoped: it hides EVERY surface at once (ticket sidebar, left-nav deploy screen, background poller). There is no way to hide only the left-nav entry for staff who work TSANet tickets. That is acceptable: the deploy screen refuses non-admins (role check in deploy.js) and Zendesk rejects its account-level ZIS calls for non-admins anyway, so for agents it is a read-only status page. Verified on d3v 2026-08-14: an excluded agent loses the sidebar panel and the nav entry together.

Neither is a security boundary; the TSANet Connect API credential is the real authorization control. When a member asks "can we hide this from agents who don't work TSANet cases?", the answer is the install-time restriction. When they ask "can we hide just the left-nav entry from staff who DO work TSANet tickets?", the answer is no; point at the admin gate instead.

---

## ZIS Bearer Token Setup

> **LEGACY — retired, retained for reference only.** This static-bearer method (and the GitHub Actions refresh job that kept it alive) was the workaround for the TSANet JWT's 60-minute expiry. It has been replaced by the ZIS **OAuth client-credentials (Microsoft Entra) connection** that mints and renews Entra tokens itself — validated end to end on Beta, with [issue #1](https://github.com/tsanetgit/Zendesk_App/issues/1) closed. Use the OAuth client-credentials connection (documented under **ZIS OAuth Client-Credentials Connection** below) for all new work; do not build the bearer-token connection or its refresh job for a new installation.

ZIS needs to store the live TSANet JWT so that ZIS flows can call the TSANet API. This requires three one-time setup steps:

### Step 1 — Create a ZIS Integration (once per Zendesk subdomain)
```bash
curl -X POST \
  "https://SUBDOMAIN.zendesk.com/api/services/zis/registry/tsanet_connect" \
  -u "EMAIL/token:API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"description":"TSANet Connect"}'
```
The integration name goes in the URL path under `/registry/` (the ZIS Registry API create-integration endpoint), not the request body. 409 Conflict = already exists, proceed.

> **The name cannot be a constant you pick for everyone.** ZIS integration names are globally unique across all of Zendesk, so `tsanet_connect` is unavailable to any account where it is already claimed, and that account gets `400 {"message":"the integration: tsanet_connect is not available for upsert by this account"}` on this very call. It is not a permissions fault and retrying will not help. Since v1.0.61 the name is a per-instance app setting, `tsanet_integration_name` (default `tsanet_connect`, charset `^[a-z0-9_-]{1,64}$` matching Zendesk's documented rule), and `deploy.js` substitutes it through the bundle's 18 ARNs plus the top-level name. Two migration hazards, both advisory rather than blocking because neither is wrong to do deliberately: **a rename does not retire the old integration** (its job specs stay installed and keep intercepting the same events, so both act on every inbound collaboration and tickets get created twice), and **ZIS connections are integration-scoped**, so `tsanet_oauth` and `zendesk` both have to be recreated under the new name. `zis/tsanet_connect_bundle.json` is a repository filename, so a blanket find-and-replace of `tsanet_connect` corrupts it; the `zis_tsanet_connect` OAuth-client references do want replacing.

### Step 2 — Use the OAuth client ZIS created for the integration
**Do not create one in Admin Center.** The registry create in Step 1 returns a
`zendesk_oauth_client` object (`identifier: zis_<integration-name>`); its numeric
`id` is what mints the ZIS token. A hand-created client is refused on every ZIS
management endpoint with `401 Authorization failed due to integration mismatch` —
see the ZIS auth-failure bullet under **Zendesk API Gotchas**. Earlier revisions of
this skill and of QUICK_START told members to create `tsanet_zis_client` by hand;
that never worked, and it blocked a member onboarding in July 2026. This is documented too: Zendesk's getting-started tutorial says the registration response contains the OAuth client and to "save the response in a safe place" because "later, you can use the client id to obtain a ZIS OAuth token". We invented a step the vendor docs never had.

### Step 3 — Install GitHub Actions Workflow
**Legacy, retired.** The refresh-token job that kept this bearer connection alive is retired along with the connection itself — do not build it for a new installation.

### Verifying the ZIS Connection
ZIS custom integrations **do not appear in Admin Center UI**. Verify via API:
```bash
curl -s -u "EMAIL/token:API_TOKEN" \
  "https://SUBDOMAIN.zendesk.com/api/services/zis/integrations/tsanet_connect/connections"
```
Note: most ZIS management endpoints reject a standard API token (401/403/404 depending on the endpoint — e.g. `connections/all` returns 403 "API token is not supported"). They require a ZIS OAuth token minted under your ZIS OAuth client. Registry create additionally accepts admin basic auth and admin OAuth bearers (client_credentials); bundle upload rejected ALL OAuth until late October 2026, accepting only admin basic auth **or an authenticated admin session**. As of 2026-10-28 it also accepts a ZIS OAuth token from the `zis_<integration-name>` client (seen on one instance, no Zendesk changelog entry; `zis/README.md` has the evidence). The session path is why the TSANet Connect app can deploy the bundle without any token (app v1.0.52+, `tsanetgit/Zendesk_App#120`).

---

## ZIS OAuth Client-Credentials Connection (Entra — successor to the bearer pattern)

Once TSANet has provisioned your service principal (see the Entra authentication section), ZIS can hold the long-lived client credential and mint/renew the short-lived Entra tokens itself. No GitHub Actions refresh job, no static bearer connection. Validated end to end on TSANet's Beta environment (issue #1 closed).

### Step 1 — Register the OAuth client (scope goes in `default_scopes`)
```bash
curl -X POST \
  "https://SUBDOMAIN.zendesk.com/api/services/zis/connections/oauth/clients/tsanet_connect" \
  -H "Authorization: Bearer ZIS_OAUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "tsanet_entra",
    "grant_type": "client_credentials",
    "client_id": "YOUR_ENTRA_CLIENT_ID",
    "client_secret": "YOUR_ENTRA_CLIENT_SECRET",
    "token_url": "https://login.microsoftonline.com/TENANT_ID/oauth2/v2.0/token",
    "default_scopes": "AUDIENCE/.default"
  }'
```
`default_scopes` is the **bare** audience GUID plus `/.default` — the `api://` prefix fails with `AADSTS500011` (see the Entra authentication section).

### Step 2 — Create the connection (no browser / admin-consent step)
```bash
curl -X POST \
  "https://SUBDOMAIN.zendesk.com/api/services/zis/connections/oauth/start/tsanet_connect" \
  -H "Authorization: Bearer ZIS_OAUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"oauth_client_name": "tsanet_entra", "name": "tsanet_oauth"}'
```
The response contains a `redirect_url` with a `verification_code`. **GET that `access_codes` URL (with the ZIS bearer) to complete creation — this step is required even for client_credentials.** The connection then holds a live `access_token` and `token_expiry`; ZIS renews expired tokens automatically by re-running the client-credentials flow.

### Gotchas (each cost real debugging time)
- **Updating a registered OAuth client is `PATCH`** `/connections/oauth/clients/{integration}/{uuid}` — `PUT` returns 405.
- **The documented force-refresh endpoint** (`POST /api/services/zis/connections/refresh/{integration}?name=...`) **returns 405** — renewal appears to be use-triggered only.
- **`AADSTS7000215` (invalid client secret) through ZIS while the same secret works directly** means the stored value is corrupted — re-PATCH the client with the verbatim secret. Watch for editor/paste artifacts (merged lines, trimmed leading punctuation).
- Show the connection with `GET /api/services/zis/connections/{integration}?name=...` to inspect `token_expiry` and confirm minting worked.
- **The connection NAME is per-instance.** Substitute your instance's connection name in **all five** TSANet API actions (`action_ts_*`) when deploying the bundle. An incomplete substitution makes ingest still return 200 while the `action_ts_*` calls silently no-op — nothing reaches TSANet.

---

## Zendesk-side `zendesk` Connection (OAuth — replaces the API-token basic-auth form)

The bundle's seven Zendesk-side actions (ticket create/search/update/read + the three finish actions) authenticate through a ZIS connection named `zendesk`. This was historically a `basic_auth` connection storing `email/token` + a Zendesk API token. **Zendesk is retiring API tokens for the Ticketing API** (creation blocked for new accounts 2026-07-28 and all accounts 2026-10-27; all tokens stop working 2027-04-30), so the connection is now an **`oauth`-type connection running the client_credentials grant against the member's own instance** — the same pattern as the Entra connection above, with `token_url` pointed at `https://SUBDOMAIN.zendesk.com/oauth/tokens`. Validated live 2026-07-07, including automatic re-mint of an expired token.

Key facts (full recipe in `zis/README.md` Prerequisites 2a–2c):
- The backing Zendesk OAuth client **must be `kind: "confidential"` at creation** — the grant rejects public clients with `unauthorized_client`, and changing `kind` later regenerates the secret while only ever displaying it truncated. Create the client as the dedicated service user; client_credentials tokens act as the client's associated user.
- **Minimal scope is `read tickets:write`.** `tickets:read` alone breaks `SearchTicket` — `/api/v2/search.json` returns 403 under it, and there is no `search:read` scope.
- Tokens from clients created on or after 2026-04-30 **expire in 30 minutes**, so a static `bearer_token` connection is not viable; only the auto-renewing `oauth` connection type works.
- **Migration on an existing install:** connection names are unique across types — delete the old `basic_auth` connection named `zendesk`, then create the `oauth` one under the same name. Zero bundle changes. Deleting a ZIS OAuth client registration cascade-deletes its connections.
- **Setup bootstrap is tokenless too** (validated 2026-07-07): the same confidential client's client_credentials bearer is accepted on ZIS registry create and on `POST /api/v2/oauth/tokens` (minting the ZIS management token). **Bundle upload was the exception until late October 2026** — `POST /registry/{integration}/bundles` rejected ALL OAuth (401 "Authorization failed due to OAuth being disabled for this API request", verified 2026-07-07 and 2026-07-27, still returned 2026-10-21), accepting an **API token** (`-u "EMAIL/token:API_TOKEN"`) or an **authenticated admin session**. As of 2026-10-28 it accepts a ZIS OAuth token minted from the `zis_<integration-name>` client: on d3v a re-upload of the installed bundle returned 200 (probe record: `tsanetgit/Zendesk_App#238`). Zendesk's developer changelog has no entry for the change, so treat it as observed behaviour that could be reversed. It does **not** need password access, and that option is gone anyway: Zendesk removed password access from remaining accounts starting 2026-01-12.

  **The documented path is now the app, not curl.** The TSANet Connect app's **nav_bar deploy screen** (v1.0.52+) uploads the bundle and installs its job specs on the admin's own session, then reads the registry back to confirm. Verified end to end on DEV 2026-07-27: 3 of 3 job specs installed, no API token or password involved. Do not tell members to mint an API token for this. API tokens are on a clock anyway: none for accounts created on/after 2026-07-28, none for anyone after 2026-10-27, all deactivated 2027-04-30.

  **The screen opens with a Current state card** (v1.0.63+, `tsanetgit/Zendesk_App#171`): a Bundle row, an App version row (`GET /api/v2/apps/{app_id}.json` → `version`, unwrapped; key on `appId` from `client.metadata()`, never on the app's name), and a Latest release row (GitHub `releases/latest` via `client.request({cors: true})`, which needs no `domainWhitelist` entry because that property governs secure settings only).

  **Never drive a redeploy recommendation from a version comparison.** The bundle and the app version move independently: v1.0.54 → v1.0.60 was six releases with zero bundle changes, so a version-compare card would have demanded six pointless redeploys, each taking the brief outage an upload causes by orphaning the installed job specs first. The Bundle row compares *content*: the substitution sites on the pristine side are wildcarded and matched structurally (settings-agnostic), and only if that passes does it compare `canon(substitute(pristine, settings))` against `canon(running)`. Structural mismatch means a different generation; structural match plus value mismatch means the settings changed since deploy. Do not "simplify" this into a version compare.

  Two traps here. **Reverse-substituting the running bundle back to placeholders is unsound** — it needs the values live *at deploy time*, which in the settings-drift case is precisely what is missing, so it misreports every settings change as a new generation. And `zis_template_version` (`2019-10-14`) is **not** a bundle version; it is Zendesk's ZIS template schema constant, identical for every bundle on the platform. The copied deploy report used to print it as though it were one.

  `GET /registry/{integration}/bundles` returns **metadata only** (uuid, name, description, `zis_template_version`) with no timestamp and no resources. Content requires `GET .../bundles/{uuid}`, which returns the bundle **unwrapped**, `resources` at top level.

---

## Auto-Accept and Partner Form Fields (v1.0.69+)

**Inbound customFields are surfaced (`tsanetgit/Zendesk_App#221`).** The collaboration READ (`GET /v1/collaboration-requests/{token}`) carries `customFields[]` (`fieldName`, `value`, `section`, `displayOrder`, `type`) — and it comes back **unordered**: sort by `displayOrder` before display, with numeric coercion (`displayOrder` can arrive as a string). Values can be typed (number/boolean) — `tostring` before rendering. The connector renders non-empty values as rows on the sidebar case card and appends a `Partner form fields:` block to the created ticket's description and first comment (searchable). Both surfaces are shape-guarded, and the guards are load-bearing: in the ZIS flow the jq is `(.collab.customFields // [])[]? | objects` — without it a malformed `customFields` kills `BuildSubmitter`, and `flow_handle_ping` has no `Catch`, so the ticket is never created and the webhook is not redelivered (silent data loss); in the sidebar it is `Array.isArray` plus an object-element filter — a throw there locks the panel on its loading spinner.

**The contact document is shown (`tsanetgit/Zendesk_App#258`).** The sidebar case card has a Document row built from `contactDocumentName` and `contactDocumentId` (`CollaborationRequestStatusDTO`): `Name (ID)`, or whichever half is present, and no row when neither is. The ZIS-created ticket does not carry it.

**Auto-accept ships as an app setting, off by default (`tsanetgit/Zendesk_App#219`).** Two paths with different policies: the `tsanet_auto_accept` checkbox handles the **unconditional** case (the flag substitutes into `BuildSubmitter`'s jq as `AUTO_ACCEPT_MODE` → `on`/`off`, so toggling only takes effect at a bundle redeploy — the deploy screen's Current state card flags toggled-but-not-redeployed; polarity is fail-safe, an unsubstituted bundle evaluates off), and the Zendesk-trigger recipe handles the **conditional** case (trigger sets TSANet Action = Accept at ticket creation; requires field actions; conditions carry the policy). Both go through `action_ts_accept` with the Zendesk ticket id as the bare `caseNumber` and the `tsanet_auto_accept_next_steps` text as `nextSteps` (default "Accepted via Zendesk.", and the same text serves field-action accepts). An in-flow accept failure lands in `AutoAcceptFail`: the ticket gets a manual-accept-needed private comment, the status field stays open, and the case stays OPEN/unresponded on the TSANet side — a failed auto-accept never shows a false accepted state anywhere.

**`engineerEmail` falls back to the TSANet API username** when the engineer-email setting is blank (both satisfy the member-domain rule). It substitutes on every deploy since v1.0.69, because the accept action is now in every bundle.

**Strip-list lesson (`tsanetgit/Zendesk_App#225`):** field-actions-off deploys on v1.0.65–v1.0.67 stripped `action_zd_get_ticket` out from under `flow_handle_ping`'s `ShowTicket` state — updates broke while creates kept working. Fixed in v1.0.69: the strip list holds only the five genuinely `flow_field_action`-exclusive resources, and `scripts/config-matrix-probe.js` CI-enforces post-strip referential integrity (every flow `ActionName` must resolve).

---

## Zendesk Custom Fields

Create these in Admin Center → Objects and rules → Tickets → Fields:

| Field Label | Type | Notes |
|---|---|---|
| TSANet Token | Text | Primary key — single token per ticket |
| TSANet Tokens Multi | Text | Optional — multi-token reference store |
| TSANet Status | Dropdown | Values: `tsanet_status_open`, `tsanet_status_accepted`, `tsanet_status_information`, `tsanet_status_rejected`, `tsanet_status_closed` |
| TSANet Partner | Text | Stores partner company name |
| TSANet Respond By | **Date** | YYYY-MM-DD format only |

**Do not copy the Field IDs out of the Admin Center URLs.** Create the fields, then open TSANet Connect from the left nav bar, click **Detect field IDs**, and click **Apply**. The app matches your fields by title, shows the full mapping before writing anything, and writes the IDs into its own settings via `PUT /api/v2/apps/installations/{id}` (app v1.0.53+, `tsanetgit/Zendesk_App#135`).

Detect refuses to guess in two cases, both of which it reports rather than working around: two fields sharing a title, and a title match whose field type is wrong. Fix the field in Admin Center and run Detect again.

### Zendesk Views
Create a view for agents to monitor active TSANet cases without opening individual tickets.

**View conditions:**
- TSANet Status | is not | Closed
- TSANet Status | is not | (empty)

**Column limitation:** The Zendesk Views API (`PUT /api/v2/views/{id}.json`) silently ignores custom field columns in `execution.columns`. Custom field columns **must be added manually** in Admin Center → Workspaces → Views after the view is created.

### SLA Breach Trigger
Create in Admin Center → Objects and rules → Business rules → Triggers:

- **Name:** `TSANet SLA Breach — Notify Assignee`
- **Conditions:** `Current tags` | `includes` | `tsanet_sla_breached` AND `Update type` | `is` | `Changed`
- **Action:** Notify user → (Assignee)

> Use `current_tags` (not `tags`) in trigger conditions — wrong field name causes silent failure.

---

## PII Retention and Data Handling

Cross-org case content (submitter names/emails, engineer names, problem narratives, partner company names) mirrors into ticket subjects, descriptions, comments, and custom fields, and persists until the member removes it. Key facts:

- **Three-copy model:** every collaboration exists in the member's ticket, the TSANet platform case, and the partner's CRM. Member-side scrubbing is local only; Connect API notes are append-only, so no erasure propagates cross-org.
- **Selectors:** `tsanet_inbound` / `tsanet_outbound` tags mark every ticket the integration touches; all retention tooling keys on them.
- **Two removal modes:** whole-ticket deletion (native deletion schedules act on archived tickets only, i.e. closed 120+ days; tag-scoped schedules need the ADPP add-on, otherwise use an API sweep) or selective scrub (redaction API permanently removes comment/attachment content; field clears leave old values in audit history, which only ticket deletion removes).
- **Person-level PII lives in comments** (redactable); custom fields carry the partner company name at most.

Full data map and recipes: [PII_Retention_and_Data_Handling.md](PII_Retention_and_Data_Handling.md).

---

## Known Bugs and Proven Fixes

| Symptom | Root Cause | Fix |
|---|---|---|
| Action buttons 2–4 do nothing silently | `prompt()`/`confirm()` blocked in cross-origin iframes | Replace with custom inline modal HTML |
| Accept returns "Error processing request" | `engineerEmail` omitted (required by the spec; the error does not say so) | Include `engineerEmail` in approval POST body |
| Accept fails with domain validation error | Agent's Zendesk email ≠ TSANet company domain | Use `settings.tsanet_username` as `engineerEmail` |
| Notes show raw HTML tags | TSANet returns HTML-formatted note `summary`/`description` | Add `stripHtml()` helper; apply before display |
| Picklist (SELECT) field shows all choices as one combined option | `options` string is newline-delimited (CRLF), not comma; `selections[]` often empty | Split `options` on `\r\n`/`\n` (fall back to commas); prefer `selections[].value` |
| Form "Partner instructions" (`adminNote`) shows raw HTML tags | `adminNote` is authored HTML but was escaped/stripped before display | Sanitize against a tag allowlist and render (links → new tab); do not escape or strip it |
| Add Note causes duplication in TSANet web app | TSANet renders both `summary` and `description` as separate labeled sections | Use two-field modal (Subject/Details); only send `description` if user fills it |
| Close button fails on inbound cases | TSANet only allows the submitting company to close | Show Close button only for outbound (`direction === 'OUTBOUND'`) cases |
| Respond By field not updating in Zendesk | Zendesk Date fields silently reject ISO datetimes | Truncate TSANet `respondBy` to `YYYY-MM-DD` with `.substring(0, 10)` |
| SLA shown on ACCEPTED cases | TSANet SLA is acknowledgment-only | Gate all SLA display and breach detection on `responded === false` |
| ZIS polling automation triggers "no requestToken" | ZIS flow requires `requestToken` but automation payload has none | ZIS polling is not viable; retire `flow_poll_tsanet`, use the ZAF poller (push delivery via callbackAuth is primary) |
| ZIS Admin Center shows no `tsanet_connect` integration | ZIS custom integrations are API-only; don't appear in Admin Center UI | Verify via `GET /api/services/zis/integrations/tsanet_connect/connections` API call |
| App upload fails with "Missing translation file for locale 'en'" | `translations/en.json` absent from ZIP | Add `translations/en.json` with minimum app name/description JSON |
| App icon missing from Zendesk apps tray | No `icon` field in manifest + no logo file | Add `"icon": "assets/logo.png"` to manifest; include 128×128 transparent PNG |
| App loads at full height on every ticket | No height check on load | Implement adaptive height: check token field on load; collapse to 44px if empty |
| Sidebar content is cut off, or a short state leaves a gap | The panel asked for a constant height regardless of content, and `flexible_height` in the manifest is not a ZAF property so it never did anything | Route every resize through `fitPanelToContent()` and call it *after* the content is in the DOM. v1.0.63, `tsanetgit/Zendesk_App#179`/`#188`/`#191` |
| "Submit failed" on an outbound case the partner actually received | Case creation and the follow-up bookkeeping on the member's own ticket shared one outer `.catch`, so a refused ticket write reported the whole submit as failed with the dialog still populated — and the natural retry opened a **second** collaboration request | Close the dialog the moment the POST resolves, then give the bookkeeping its own handler that reports partial success, names the token, and says not to resubmit. The outer catch must be reachable only *before* creation. v1.0.63, `tsanetgit/Zendesk_App#169` |
| Deploy reports `jobspec_field_action` invalid, then not installed, on a deploy that worked | The install loop and `verify()` derived their job-spec list from the *embedded* bundle while `stripFieldActions()` had removed that spec from the text actually uploaded | Derive the expected list from the uploaded text (`JSON.parse(sub.text)`), not from `state.bundle`. Hits essentially every fresh install, since field actions are off until the fields exist. v1.0.62, `tsanetgit/Zendesk_App#176` |
| `POST /registry/{name}` returns `400 ... is not available for upsert by this account` | ZIS integration names are globally unique across all of Zendesk, and `tsanet_connect` is already claimed | Not a permissions fault and not retryable. The name is a per-instance app setting (`tsanet_integration_name`) as of v1.0.61; register your own and set it. See *ZIS Bearer Token Setup* below |
| `pillow`/PIL import errors on macOS Python 3.14+ | Homebrew pip3 installs to Python 3.9 site-packages | Use Node `sharp` for image generation instead |

---

## Zendesk API Gotchas

- **Trigger field names:** use `current_tags` (not `tags`) for tag conditions; `assignee_id` (not `assignee`) for recipient. Wrong values return "Invalid rule target."
- **Tag POST is NOT additive, whatever its name says.** Zendesk documents `POST /api/v2/tickets/{id}/tags.json` as **"Add Tags"** and it **replaces** the ticket's whole tag set. Probed 2026-07-29 on a scratch ticket carrying two tags, on an instance with no trigger or automation touching tags: a POST of one tag left exactly that tag, the response echoed only the posted tag, and the audit recorded `['a','b'] -> ['c']`. This entry previously asserted the opposite, and that is what shipped `tsanetgit/Zendesk_App#165` — the first SLA breach on a ticket, and every outbound case opened from a support ticket, deleted the member's own tags.
  - **Tagger (dropdown) custom fields are stored as tags**, so replacing the tags also blanks those fields. That is how `TSANet Status` went empty on breached tickets.
  - `additional_tags` is not the escape hatch: on the single-ticket update endpoint it returns **200 and writes nothing**, with no audit event.
  - **What works:** read the ticket, then `PUT /api/v2/tickets/{id}.json` with `tags: existing.concat([tag])` plus `safe_update: true` and `updated_stamp: ticket.updated_at`. A stale stamp returns **409 UpdateConflict** and writes nothing, so a concurrent edit fails loudly rather than being clobbered. Shipped as `addTicketTag()` in v1.0.60.
  - **Verify a tag write from the ticket audit, never from the API response.** Both failing calls above returned success.
- **Ticket comments via PUT:** to post an internal comment programmatically: `PUT /api/v2/tickets/{id}.json` with `ticket.comment.public: false`. Do not use the Comments endpoint — it doesn't support the internal flag the same way.
- **Views API custom columns:** silently ignored for custom fields. Manual configuration required.
- **ZIS management endpoints:** reject standard API tokens (401/403/404 by endpoint); require a ZIS OAuth token. Registry create + bundle upload are the exceptions that accept admin basic auth, and bundle upload additionally accepts an admin session (which is how the app deploys it, v1.0.52+). Bundle upload rejected OAuth outright until late October 2026; as of 2026-10-28 it accepts a ZIS OAuth token from the `zis_<integration-name>` client (seen on one instance, no Zendesk changelog entry).
- **ZIS auth failures discriminate cleanly — read the exact string, don't infer.** Three different causes, three distinct plain-text bodies (probed live on a ZIS instance 2026-07-30):
  - `401 Authorization failed due to integration mismatch` — **the credential is valid**, and there are two causes. **(1) The token was minted from the wrong OAuth client.** A ZIS token is bound to exactly one integration, and the binding comes from the client that minted it: only `zis_<integration-name>`, which ZIS auto-creates on registry create and returns as `zendesk_oauth_client`, works. Verified on d3v: a token from `zis_tsanet_connect` returns 200 on `tsanet_connect` and mismatch on a second integration, while a token from an ordinary confidential admin client returns mismatch on both. List clients with `GET /api/v2/oauth/clients.json` and mint from the `zis_*` entry's numeric id (the secret is not needed). **(2) The integration in the URL path is not registered** on that account, or is capitalized differently (`TSANet_Connect` fails). Confirm with `GET /api/services/zis/registry/{integration}/job_specs` — 200 means the container exists.
  - `401 Authentication failed` — the bearer is missing, empty, malformed, or expired. This is what an unset `$ZIS_TOKEN` produces, so seeing the mismatch string instead **rules the token out**.
  - `403 API token is not supported` — a Zendesk API token was sent where a ZIS OAuth token is required.
- **Registry create is admin-only, and `client_credentials` tokens act as the user their OAuth client was created under.** A client created by a non-admin still mints setup and ZIS tokens successfully, so the first failure is the registry create itself. Create the OAuth client while signed in as an administrator.
- **ZIS integration names are GLOBALLY UNIQUE across all of Zendesk, and this is documented.** [Zendesk's own tutorial](https://developer.zendesk.com/documentation/integration-services/zis-tutorials/getting-started/building-your-first-zis-integration/) says it plainly: "The name you choose has to be globally unique and can be up to 64 characters long", with the charset "lower-case letters (a-z), numbers, hyphens (-), and underscores (_)". Register a name and no other Zendesk customer can ever use it. `POST /api/services/zis/registry/{name}` returns `400 {"message":"the integration: <name> is not available for upsert by this account"}` when the name is already taken — by design, not a permissions fault, and not something to debug on the member's side. Consequence for this connector: `tsanet_connect` is claimed, so every member needs their own name, and the bundle + `deploy.js` had it hardcoded until `tsanetgit/Zendesk_App#174`. **Read the vendor tutorial before probing runtime behaviour** — this cost months and two blocked onboardings, and it was in the getting-started page the whole time.

---

## TSANet API Gotchas

- **Collaboration-read `customFields` come back unordered** — sort by `displayOrder` (numeric-coerce; it can arrive as a string) before display; values can be typed (number/boolean). See *Auto-Accept and Partner Form Fields*.
- **Inbound push registration is TWO calls, and the endpoint version matters.** Members read "send TSANet the ingest URL" as an email; it is not. (1) `POST /api/services/zis/inbound_webhooks/generic/{integration}` on **Zendesk** returns the ingest URL, Basic credentials and `uuid`, all shown once. (2) `POST /v2/webhooks` on **TSANet** with `{"callbackUrl": <ingest URL>, "eventTypes": ["org.tsanet.connect.collaboration-request.created", "org.tsanet.connect.collaboration-request.note.created"], "callbackAuth": {"type":"BASIC","username":..,"password":..}}` subscribes TSANet to it. List both `eventTypes`: omitted means all five v2 types, and the other three are untested with the bundle. Save the response `id` (for later management) and `secret` (HMAC key, creation-only).
  - **v2 needs the app v1.0.72 bundle or later.** `flow_handle_ping`'s first state, `NormalizeEvent`, reads the token and event from either the v1 flat payload or the v2 CloudEvent and maps the v2 creation type to `collaboration-request.created`; other v2 types pass through unchanged, so `GuardCreate` keeps them from creating a ticket and they update an existing one. On an older bundle every v2 delivery fails at `GetCollaboration` with "JSON path not found: requestToken" in the Integration Log, and no ticket is created.
  - **One subscription per install, never v1 and v2 together.** Each delivers every event, and the two creation runs both pass the `external_id` lookup before either ticket exists, so each case gets two tickets (reproduced on Beta).
  - `POST /v1/webhooks` and `GET /v1/webhooks` are `deprecated` with `x-sunset: 2027-07-31` in the spec on Connect-API-Code `develop` (`tsanetgit/Connect-API-Code#261`; provisional, `tsanetgit/Connect-API-Code#211`). Production's served spec says 2027-01-01 until the release that ships `tsanetgit/Connect-API-Code#261`. `DELETE /v1/webhooks/{id}` and `GET /v1/webhooks/{id}/deliveries` are not, and they work on v2 subscriptions; there is no v2 delete. Moving existing v1 installs to v2 is `tsanetgit/Zendesk_App#101`.
- **`documentId` is required on case submission** — get it fresh from the form endpoint every time. Do not cache long-term; vendors update their forms.
- **Partner search returns an array** — a company with multiple departments returns multiple results. Use `departmentId` for precise routing when available.
- **Test submissions:** set `testSubmission: true` on POST to submit without creating real SLA timers or notifications.
- **`token` is the primary key** — save it immediately on case creation. The numeric `id` field exists but `token` is used in all API paths.
- **Incremental poll pattern:** store `updatedAt` of the last synced record; pass as `updatedAfter` on next poll. This matches the Salesforce connector's 15-minute sync pattern.
- **SELECT field `options` are newline-delimited** — the process-form `customFields[].options` string separates choices with `\r\n`, not commas, and `selections[]` is often empty. Split on newlines. See *Process Form Rendering*.
- **`adminNote` is HTML to render, not strip** — the form's admin note ("Partner instructions") is authored HTML (links); sanitize and render it. Only note `summary`/`description` should be stripped to plain text.
- **All `/v1` error responses default to HTTP 500** for business-rule/authz/validation rejections (`{"message"}` body) — permanent, by design, not a bug. Send `Accept: application/json, application/problem+json` for the documented 4xx status + RFC 7807 body. See *Error Handling* above.

---

## Quick Implementation Checklist

**For a new member implementing ZAF + ZIS:**

- [ ] Get TSANet API credentials from membership@tsanet.org
- [ ] Create 5 Zendesk custom fields (Token, Tokens Multi, Status, Partner, Respond By)
- [ ] Run **Detect field IDs** → **Apply** from the app's nav-bar screen (do not copy IDs from Admin Center URLs)
- [ ] Create the ZIS integration via API under your own globally unique name (`tsanet_connect` is already claimed — see "ZIS Integration Naming")
- [ ] Use the OAuth client ZIS creates for that integration — do not create one in Admin Center (hand-created clients are refused with `integration mismatch`)
- [ ] Build ZAF app (use custom modal — no `prompt()`/`confirm()`)
- [ ] Test Accept with `engineerEmail` = `tsanet_username`
- [ ] Verify note add uses Subject+Details two-field pattern
- [ ] Implement note mirroring (`syncNotesToZendesk`) with `tsanet-note-id:` dedup marker
- [ ] Add `translations/en.json` to ZIP (Zendesk rejects without it)
- [ ] Add 128×128 `logo.png` + `"icon"` to manifest
- [ ] Implement adaptive height (collapse on non-TSANet tickets)
- [ ] Deploy via Admin Center manual upload (API upload is broken)
- [ ] Create `TSANet SLA Breach — Notify Assignee` Zendesk trigger
- [ ] Create TSANet Active Collaborations view; add custom field columns manually

---

## Reference: CollaborationRequestDTO Fields

| Field | Type | Notes |
|---|---|---|
| `token` | string | **Primary key — save this immediately** |
| `id` | int64 | Internal numeric ID |
| `status` | enum | OPEN, INFORMATION, ACCEPTED, REJECTED, CLOSED, PENDINGACTION. `/v2/` list filters also accept `ALL` |
| `direction` | enum | OUTBOUND (you submitted), INBOUND (you received) |
| `priority` | enum | LOW, MEDIUM, HIGH |
| `respondBy` | datetime | SLA deadline — truncate to YYYY-MM-DD for Zendesk date fields |
| `responded` | bool | `false` = SLA clock running; `true` = acknowledged |
| `submitterCaseNumber` | string | Your case number (set on submission) |
| `receiverCaseNumber` | string | Partner's case number (set on their acceptance) |
| `submitterContactDetails` | object | Submitter engineer `{name, email, phone}`. Not always present. The ZIS inbound flow stamps a `Submitter: Name <email>` line onto the created Zendesk ticket from this (issue #57) |
| `caseNotes` | array | All CaseNoteDTO records — HTML content, strip before display |
| `caseResponses` | array | Approval, rejection, info request records |
