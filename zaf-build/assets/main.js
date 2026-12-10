/**
 * TSANet Connect ZAF App. Version lives in manifest.json; this banner used to
 * carry its own copy and drifted eleven releases behind, so it no longer does.
 * Public Add Note: post the public comment only; #35 forwards it (no explicit
 * /notes) so the partner gets it once, not twice (issue #38).
 * client.metadata() with .then() chains after app.registered
 * Includes: New Collaboration, Sync Inbound Cases, action buttons,
 * forwarded-reply echo suppression in syncNotesToZendesk (issue #34),
 * per-note public/internal toggle in Add Note — internal notes stay in
 * Zendesk only (never propagated to TSANet)
 */
(function() {
'use strict';

// ── State ─────────────────────────────────────────────────────────────────────
var client          = null;
var settings        = {};
var agentRole       = null;  // cached at boot; see agentMayAct() (issue #97)
var collaborations  = [];
var _jwt            = null;
var _jwtExpiry      = 0;
var selectedPartner = null;
var currentForm     = null;
var _modalCb        = null;

// ── ZAF Init ──────────────────────────────────────────────────────────────────
if (typeof ZAFClient === 'undefined') {
  show('loading', false);
  showError('Open inside a Zendesk ticket.');
} else {
  client = ZAFClient.init();

  client.on('app.registered', function() {
    client.metadata().then(function(meta) {
      settings = meta.settings || {};

      // tsanet_password is a secure setting and is NOT exposed to front-end JS,
      // so it can't be checked here — a missing/invalid password surfaces on login.
      if (!settings.tsanet_username) {
        show('loading', false);
        showError('TSANet credentials are empty. Go to Admin Center → Apps → TSANet Connect → Settings and enter your username and password.');
        return;
      }

      // The four core field ids are optional in the manifest so a member can
      // install before the fields exist (#137); Detect fills them in afterwards.
      // Until it has, this app cannot read or write TSANet data on a ticket —
      // every custom_field lookup misses, and the ticket search would build
      // "custom_field_:TOKEN", a malformed query. Without this guard the panel
      // renders normally and reports no collaborations, which is indistinguishable
      // from a ticket that genuinely has none.
      var unsetIds = ['field_id_token', 'field_id_status', 'field_id_partner', 'field_id_respond_by']
        .filter(function(k) { return !String(settings[k] == null ? '' : settings[k]).trim(); });
      if (unsetIds.length) {
        show('loading', false);
        showError('TSANet Connect is not configured yet — missing ' + unsetIds.join(', ') +
                  '. An admin should open TSANet Connect from the left nav bar, click ' +
                  '"Detect field IDs", then Apply. No hand-copying of field IDs is needed.');
        return;
      }

      client.get('currentUser').then(function(d) {
        agentRole = (d.currentUser && d.currentUser.role) || '';
      }).catch(function() { agentRole = ''; }).then(function() {
        if (!agentMayAct()) {
          // Hide the collaboration-creation entry points for unauthorized roles.
          var b1 = document.getElementById('btn-new-collab');
          var b2 = document.getElementById('btn-compact-new');
          if (b1) b1.style.display = 'none';
          if (b2) b2.style.display = 'none';
        }
        loadCollaborations();
      });
      client.on('ticket.tags.changed', loadCollaborations);

      // Partner-side updates (accept/reject, notes) reach Zendesk with no inbound
      // webhook, so refresh the panel on an interval. Quiet (no loading flash) and
      // guarded: skip while the agent is mid-interaction (New Collaboration dialog
      // or a modal open) so a refresh never wipes in-progress input.
      setInterval(function() {
        var dialogOpen = document.getElementById('new-collab-dialog').style.display === 'block';
        var modalOpen  = document.getElementById('tsanet-modal').style.display === 'block';
        if (dialogOpen || modalOpen) return;
        loadCollaborations(true);
      }, 60000);

    }).catch(function(err) {
      show('loading', false);
      showError('Could not load app settings: ' + (err.message || String(err)));
    });
  });
}

// ── TSANet Auth ───────────────────────────────────────────────────────────────
// The API version lives here rather than in each call site, which is how the
// sunset on GET /v1/collaboration-requests stayed invisible for so long: the
// call-site literals named the path and its query string with no version in
// them at all (tsanetgit/Zendesk_App#144). Pass a version to reach anything
// but v1.
//
// One of those literals is deliberately not quoted here. check_deprecated_endpoints
// matches how a call is WRITTEN, so a sample of the deprecated form in a comment is
// indistinguishable from the call itself and makes the check report a call site that
// no longer exists.
// audit-anchor: default-api-version v1
var DEFAULT_API_VERSION = 'v1';

function baseUrl(version) {
  var host = (settings.tsanet_env === 'PRODUCTION')
    ? 'https://connect2.tsanet.org'
    : 'https://connect2.tsanet.net';
  return host + '/' + (version || DEFAULT_API_VERSION);
}

function getJwt() {
  if (_jwt && Date.now() < _jwtExpiry) return Promise.resolve(_jwt);
  // Log in through the ZAF proxy with secure:true so the proxy substitutes the
  // {{setting.tsanet_password}} placeholder server-side — the password is never
  // present in front-end JS. Requires proxy mode (no cors:true) to a
  // domainWhitelist host. The token-based calls below carry only the JWT.
  // Accepting application/problem+json opts into the API's documented 4xx codes +
  // RFC 7807 error bodies (without it, legacy mode returns 500 {"message"} for
  // expected rejections — tsanetgit/Connect-API-Code#122). application/json is
  // listed first so SUCCESS responses keep their normal content type; the error
  // resolver only needs problem+json present in the Accept list (verified on BETA).
  return client.request({
    url: baseUrl() + '/login',
    type: 'POST',
    contentType: 'application/json',
    dataType: 'json',
    headers: { Accept: 'application/json, application/problem+json' },
    secure: true,
    data: JSON.stringify({ username: settings.tsanet_username, password: '{{setting.tsanet_password}}' })
  }).then(function(d) {
    if (!d || !d.accessToken) throw new Error('TSANet login returned no token');
    _jwt = d.accessToken;
    _jwtExpiry = Date.now() + 50 * 60 * 1000;
    // Our registered domain, used to attribute notes by creatorEmail rather
    // than by company-name string equality (tsanetgit/Zendesk_App#98). Fetched
    // once per login, best-effort: attribution falls back to name matching if
    // this never lands, so a /me failure must not break login.
    fetchOurDomain(_jwt);
    return _jwt;
  }, function(err) {
    var status = (err && err.status) || '?';
    var body = (err && err.responseJSON) || {};
    var detail = body.detail || body.title || body.message || (err && err.responseText) || '';
    throw new Error('TSANet login failed (HTTP ' + status + '). Check credentials. Server: ' + String(detail).substring(0, 80));
  });
}

// (path, version, retried): caller-facing arguments first, the internal retry
// flag last, matching tsanetPost below and background.html's copy. The two
// files disagreed for one release (tsanetgit/Zendesk_App#159) — both were
// internally consistent, so a call copied between them bound `version` to a
// boolean and silently fell back to v1 with nothing to catch it.
function tsanetGet(path, version, retried) {
  return getJwt().then(function(jwt) {
    return fetch(baseUrl(version) + path, { headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/json, application/problem+json' } });
  }).then(function(res) {
    // Re-login and retry a 401 once; a second 401 falls through to error
    // parsing (a fresh token that still 401s won't be fixed by another login).
    if (res.status === 401 && !retried) { _jwt = null; return tsanetGet(path, version, true); }
    if (!res.ok) return res.json().catch(function() { return {}; }).then(function(errBody) {
      // Surface TSANet's actual error message (RFC 7807 detail/title, or legacy message)
      var msg = errBody.detail || errBody.title || errBody.message || errBody.error || ('TSANet GET failed: ' + res.status);
      throw new Error(msg);
    });
    return res.json();
  });
}

function tsanetPost(path, body, retried) {
  return getJwt().then(function(jwt) {
    return fetch(baseUrl() + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwt, Accept: 'application/json, application/problem+json' },
      body: JSON.stringify(body)
    });
  }).then(function(res) {
    // Re-login and retry a 401 once; a second 401 falls through to error
    // parsing (a fresh token that still 401s won't be fixed by another login).
    if (res.status === 401 && !retried) { _jwt = null; return tsanetPost(path, body, true); }
    if (!res.ok) return res.json().catch(function() { return {}; }).then(function(errBody) {
      // Surface TSANet's actual error message (RFC 7807 detail/title, or legacy message)
      var msg = errBody.detail || errBody.title || errBody.message || errBody.error || ('HTTP ' + res.status);
      throw new Error(msg);
    });
    return res.json();
  });
}

// ── Zendesk helpers ───────────────────────────────────────────────────────────
function getTicket() {
  return client.get('ticket').then(function(d) { return d.ticket; });
}

// Read tokens via Zendesk REST API (reliable — ZAF custom field path API is version-sensitive)
function getTokens() {
  return client.get('ticket.id').then(function(d) {
    var ticketId = d['ticket.id'];
    return client.request({
      url: '/api/v2/tickets/' + ticketId + '.json',
      type: 'GET'
    }).then(function(data) {
      var cf = data.ticket.custom_fields || [];
      var tokenField = cf.find(function(f) { return String(f.id) === String(settings.field_id_token); });
      var multiField = cf.find(function(f) { return String(f.id) === String(settings.field_id_tokens_multi); });
      var primary = tokenField ? (tokenField.value || null) : null;
      var multi = [];
      try { multi = JSON.parse(multiField && multiField.value ? multiField.value : '[]'); } catch(e) {}
      var all = primary ? [primary] : [];
      for (var i = 0; i < multi.length; i++) {
        if (multi[i] && all.indexOf(multi[i]) === -1) all.push(multi[i]);
      }
      return all;
    });
  });
}

function getTicketId() {
  return client.get('ticket.id').then(function(d) { return d['ticket.id']; });
}

function writeFields(ticketId, fields) {
  return client.request({
    url: '/api/v2/tickets/' + ticketId + '.json',
    type: 'PUT',
    contentType: 'application/json',
    data: JSON.stringify({ ticket: { custom_fields: fields.map(function(f) {
      return { id: parseInt(f.id), value: f.value };
    }) } })
  });
}

// Add one tag without disturbing the ticket's other tags. Resolves true if it
// wrote, false if the tag was already there.
//
// Zendesk names POST /api/v2/tickets/{id}/tags.json "Add Tags", and it does NOT
// add: it REPLACES the tag set. Probed 2026-07-29 on a scratch ticket carrying two
// tags, with no trigger or automation on the instance touching tags: a POST of one
// tag left exactly that one tag, the response body echoed only the posted tag, and
// the ticket audit recorded ['probe_keep_a','probe_keep_b'] -> ['probe_added_c'].
// Both tag writes in this app used it and silently destroyed whatever else was on
// the ticket, including the tagger-backed TSANet Status field, which Zendesk stores
// as a tag (tsanetgit/Zendesk_App#165).
//
// `additional_tags` is not the way out either: on the single-ticket update endpoint
// it returns 200 and writes nothing, with no audit event.
//
// So read, write the union, and guard the write with safe_update so a ticket that
// changed underneath us is rejected (409 UpdateConflict) instead of being clobbered
// by a stale tag list. One retry absorbs the ordinary race; a second conflict is
// left for the caller rather than looped on, so this cannot become the kind of
// unbounded retry chain tsanetgit/Zendesk_App#155 removed.
//
// background.html carries the same function with the same signature. Keep them
// identical; the two files have already drifted once on a shared helper's argument
// order.
function addTicketTag(ticketId, tag, retried) {
  return client.request({ url: '/api/v2/tickets/' + ticketId + '.json', type: 'GET' })
    .then(function(d) {
      var tags = (d && d.ticket && d.ticket.tags) || [];
      if (tags.indexOf(tag) !== -1) return false;
      return client.request({
        url: '/api/v2/tickets/' + ticketId + '.json',
        type: 'PUT',
        contentType: 'application/json',
        data: JSON.stringify({
          ticket: {
            tags: tags.concat([tag]),
            safe_update: true,
            updated_stamp: d.ticket.updated_at
          }
        })
      }).then(function() { return true; }, function(err) {
        if (((err && err.status) || 0) === 409 && !retried) {
          return addTicketTag(ticketId, tag, true);
        }
        throw err;
      });
    });
}

// ── Load collaborations ───────────────────────────────────────────────────────
// ── Panel height ─────────────────────────────────────────────────────────────
// The sidebar used to ask for 600px whenever it was not collapsed, which truncates
// anything taller and pads anything shorter. EDB reported the second half of that:
// a single-field form still needed scrolling (tsanetgit/Zendesk_App#179).
//
// No manifest setting makes it fit its CONTENT. `size` does take a height, but a fixed
// initial height is the problem rather than the cure. The manifest declared
// "flexible_height": true on both locations, and that is NOT a ZAF property at all — a
// location object takes url, autoHide, autoLoad, flexible, signed and size — so it was
// silently ignored by every release that shipped it. The real property, `flexible`,
// governs WIDTH, and only for ticket_sidebar. Height is whatever the app asks for, so
// it has to be asked for from the content.
//
// Clamped at both ends. Unbounded growth on a ticket carrying many collaborations
// would push the rest of the apps tray out of reach; above the clamp a long list
// scrolls inside the pane, which is the behaviour it should have anyway.
// Floor for the clamp, and nothing else. It was ALSO the collapsed compact bar's
// height until tsanetgit/Zendesk_App#188: the bar measures 62px at the 320px sidebar
// width, so asking for 44 made the one state a new ticket ever reaches scroll. No
// state asserts its own height now; every one of them measures.
var PANEL_MIN_H = 44;
// ONE cap for every state. #190 briefly had two, 800 for the list and 2000 for a form,
// because 800 had been chosen for the list and truncated 41% of partner forms. The list
// then turned out to need the same room as the form, so the split earned nothing and is
// gone, along with the visibility discriminator it required.
//
// Both states were measured at the 320px sidebar width. Forms, from all 110 live
// partner forms on BETA (46 of them, 41%, needed more than 800):
//
//   16 fields  1409px  Test Evernex        <- tallest form in the member base
//   10 fields  1113px  Microsoft | Standard
//    9 fields  1017px  Cisco | WebEx Support, Test IBM | SUPPORT
//    6 fields   889px  IBM | Common Customer Issue (with an admin note)
//
// The collaboration list, per card carrying its notes thread:
//
//   1 card,  2 notes    510px      1 card,  5 notes    699px
//   2 cards, 2 notes    888px      3 cards, 2 notes   1266px
//   3 cards, 5 notes   1833px      5 cards, 2 notes   2022px  <- still over
//
// 2000 is deliberately not fitted to either set. The warning is what 800 did: 71 of the
// 110 forms need 793px and cleared it by SEVEN pixels, so a label wrapping to a second
// line would have truncated most of the member base rather than 41% of it.
//
// The list is genuinely unbounded in a way a form is not, since a ticket can accrue
// arbitrarily many collaborations and notes, so a cap still has to exist and a busy
// enough ticket will still scroll. If the apps tray is shorter than what the app asks
// for, the tray scrolls as a column, which is one scrollbar rather than two nested.
var PANEL_MAX_H = 2000;
// Slack over the measurement. body carries padding: 8px, which scrollHeight already
// counts. It does NOT carry the browser's default 8px margin, which index.html:14
// zeroes with `* { margin: 0 }` and computed style confirms as 0px; the comment here
// claimed otherwise and anyone tuning this number was reading a false premise
// (tsanetgit/Zendesk_App#188). The slack is kept because a fit that lands a pixel
// short grows a scrollbar, and being a few pixels tall costs nothing.
var PANEL_PAD_H = 20;

// The ONLY place this file asks ZAF to resize, so the guard below cannot be bypassed by
// a call site that forgets it. That is a representation rather than a rule: a second
// unguarded call is what this started as, and a probe caught it.
//
// The guard is load-bearing rather than defensive habit. deploy.js:222 wraps this
// identical call, so the repo already treats it as one that can throw. One of the call
// sites this change adds sits inside handleSubmit's post-creation region, which must
// never reject: a throw there reaches the outer .catch and renders "Submit failed" for a
// collaboration case the partner already has. That is tsanetgit/Zendesk_App#169 arriving
// back through the fix for #179, and the two changes touch at exactly that line.
//
// Failing to resize is cosmetic. Reporting a created case as a failed submit is not.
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

function loadCollaborations(quiet) {
  if (!quiet) show('loading', true);
  hideInfoBanner();

  return getTokens().then(function(tokens) {
    if (!tokens.length) {
      // No TSANet data on this ticket — collapse to compact bar
      show('loading', false);
      show('compact-bar', true);
      // Collapsed is still a deliberate state, but its height is measured like every
      // other one. Asserting PANEL_MIN_H here was wrong twice over: the bar needs 62px
      // at the 320px sidebar width, and a new ticket reaches this branch and no other,
      // so the number nobody checked was the only number most members ever saw
      // (tsanetgit/Zendesk_App#188). The clamp keeps 44 as the floor.
      fitPanelToContent();
      return;
    }
    // TSANet ticket — show full panel
    show('compact-bar', false);
    show('btn-new-collab', true);
    show('btn-sync-inbound', true);
    show('tsanet-notice', true);
    show('empty-state', false);
    // Fit twice on purpose. The old 600px was asked for HERE, before the cards
    // exist, which is most of why a constant was needed at all: at this point the
    // panel is a spinner. This first call fits the loading state; the one after
    // renderAll fits the cards it was waiting for.
    fitPanelToContent();
    return Promise.all(tokens.map(function(t) {
      return tsanetGet('/collaboration-requests/' + t).catch(function() { return null; });
    })).then(function(results) {
      collaborations = results.filter(Boolean);
      renderAll();
      show('loading', false);
      fitPanelToContent();
      // Sync live TSANet status back to Zendesk ticket fields
      syncStatusToTicket(collaborations);
    });
  }).catch(function(err) {
    show('loading', false);
    showError(err.message || String(err));
  });
}

// ── Status sync ──────────────────────────────────────────────────────────────
// Called after every load — writes live TSANet status back to Zendesk fields
// so ticket fields never go stale (e.g. OPEN showing when TSANet says ACCEPTED)
function syncStatusToTicket(collabs) {
  if (!collabs || !collabs.length) return;

  getTicketId().then(function(ticketId) {
    // Use the first collaboration's status as the primary (most tickets have one)
    var primary = collabs[0];
    var zdStatus = 'tsanet_status_' + primary.status.toLowerCase();

    // Read current Zendesk status field
    client.request({
      url: '/api/v2/tickets/' + ticketId + '.json',
      type: 'GET'
    }).then(function(data) {
      var cf = data.ticket.custom_fields || [];
      var statusField = cf.find(function(f) { return String(f.id) === String(settings.field_id_status); });
      var currentZdStatus = statusField ? statusField.value : null;

      var updates = [];

      // Sync status if drifted
      if (currentZdStatus !== zdStatus) {
        console.log('[TSANet] Syncing status: ' + currentZdStatus + ' → ' + zdStatus);
        updates.push({ id: settings.field_id_status, value: zdStatus });
      }

      // Also sync token field if missing
      var tokenField = cf.find(function(f) { return String(f.id) === String(settings.field_id_token); });
      if (!tokenField || !tokenField.value) {
        updates.push({ id: settings.field_id_token, value: primary.token });
      }

      // Sync partner name
      var partnerField = cf.find(function(f) { return String(f.id) === String(settings.field_id_partner); });
      var partner = primary.direction === 'INBOUND' ? primary.submitCompanyName : primary.receiveCompanyName;
      if (!partnerField || partnerField.value !== partner) {
        updates.push({ id: settings.field_id_partner, value: partner });
      }

      // Sync respond_by deadline — only while SLA is active (responded === false = OPEN).
      // Clear the field once acknowledged so Zendesk automations don't fire on cases
      // where the SLA obligation has already been met.
      // Zendesk date fields require YYYY-MM-DD; TSANet respondBy is ISO datetime.
      if (settings.field_id_respond_by) {
        var respondByField = cf.find(function(f) { return String(f.id) === String(settings.field_id_respond_by); });
        var newRespondBy = (primary.respondBy && primary.responded === false)
          ? primary.respondBy.substring(0, 10)  // Extract YYYY-MM-DD from ISO string
          : null;                                // Clear once acknowledged
        var currentRespondBy = respondByField ? respondByField.value : null;
        if (currentRespondBy !== newRespondBy) {
          updates.push({ id: settings.field_id_respond_by, value: newRespondBy });
        }
      }

      if (updates.length) {
        writeFields(ticketId, updates).catch(function(e) {
          console.warn('[TSANet] Status sync write failed:', e.message);
        });
      }
    }).catch(function() {}); // silent — sync is best-effort
  }).catch(function() {});
}

// ── Render ────────────────────────────────────────────────────────────────────
function renderAll() {
  var list = document.getElementById('collab-list');
  list.innerHTML = '';
  hideInfoBanner();

  var infoCollab = null;
  for (var i = 0; i < collaborations.length; i++) {
    if (collaborations[i].status === 'INFORMATION' && collaborations[i].direction === 'OUTBOUND') {
      infoCollab = collaborations[i]; break;
    }
  }
  if (infoCollab) {
    var req = null;
    var responses = infoCollab.caseResponses || [];
    for (var j = responses.length - 1; j >= 0; j--) {
      if (responses[j].type === 'INFORMATION_REQUEST') { req = responses[j]; break; }
    }
    var token = infoCollab.token;
    showInfoBanner(req ? req.requestedInformation : null, function() { handleRespondInfo(token); });
  }

  for (var k = 0; k < collaborations.length; k++) {
    list.appendChild(renderCard(collaborations[k]));
  }
  if (!collaborations.length) show('empty-state', true);
}

function renderCard(collab) {
  var isInbound = collab.direction === 'INBOUND';
  var partner   = isInbound ? collab.submitCompanyName : collab.receiveCompanyName;
  var sla       = slaDisplay(collab.respondBy);

  // SLA = acknowledgment only. Once responded (Accept/Reject/Req Info), TSANet
  // stops tracking — "the system no longer tracks the case." Only show countdown
  // on OPEN cases where the initial response is still outstanding.
  var showSla = collab.respondBy && collab.responded === false;

  // Partner process-form fields (#221): one row per field with a non-empty
  // value, flat and displayOrder-sorted. The DTO also carries `section`;
  // deliberately ignored — a sidebar card doesn't need grouping. No direction
  // branch: outbound cases carry the values we submitted, equally worth showing.
  // Every string is partner-controlled, so esc() both halves; values are
  // pre-stringified because esc() renders falsy input (a literal 0) as ''.
  // Shape-guarded (QA on #223): customFields present-but-not-an-array, or array
  // elements that aren't objects, must render nothing — `|| []` passes any
  // truthy wrong type, and a throw here leaves the whole panel stuck on its
  // loading spinner (renderAll clears the list first and nothing catches).
  // Mirrors the jq side's `[]? | objects` guard; values trimmed to match too.
  var cfRows = (Array.isArray(collab.customFields) ? collab.customFields : [])
    .filter(function (f) { return f && typeof f === 'object' && f.value != null && String(f.value).trim() !== ''; })
    .sort(function (a, b) { return (Number(a.displayOrder) || 0) - (Number(b.displayOrder) || 0); })
    .map(function (f) {
      return '<div class="card-row"><span class="card-label">' + esc(String(f.fieldName || 'Field')) +
             '</span><span class="card-value" style="max-width:60%;white-space:normal;text-align:right;">' +
             esc(String(f.value).trim()) + '</span></div>';
    })
    .join('');

  // Document ID (#258): CollaborationRequestStatusDTO's contactDocumentId and
  // contactDocumentName, the contact document used to create the case. Shown
  // as "Name (ID)", or whichever half is present; no row when neither is.
  var docId = collab.contactDocumentId != null ? String(collab.contactDocumentId) : '';
  var docName = typeof collab.contactDocumentName === 'string' ? collab.contactDocumentName.trim() : '';
  var docLabel = docName && docId ? docName + ' (' + docId + ')' : (docName || docId);

  var card = document.createElement('div');
  card.className = 'collab-card';
  card.innerHTML =
    '<div class="card-header">' +
      '<span class="card-partner">' + esc(partner) + '</span>' +
      '<span class="status-badge status-' + esc(collab.status) + '">' + esc(collab.status) + '</span>' +
    '</div>' +
    '<div class="card-body">' +
      '<div class="card-row"><span class="card-label">Direction</span><span class="card-value">' + (isInbound ? '← Inbound' : 'Outbound →') + '</span></div>' +
      '<div class="card-row"><span class="card-label">Priority</span><span class="card-value">' + esc(collab.priority || '—') + '</span></div>' +
      (showSla ? '<div class="card-row"><span class="card-label">SLA</span><span class="card-value ' + sla.css + '">' + esc(sla.label) + '</span></div>' : '') +
      (collab.summary   ? '<div class="card-row"><span class="card-label">Summary</span><span class="card-value" style="max-width:60%;white-space:normal;text-align:right;">' + esc(collab.summary) + '</span></div>' : '') +
      (docLabel ? '<div class="card-row"><span class="card-label">Document</span><span class="card-value" style="max-width:60%;white-space:normal;text-align:right;">' + esc(docLabel) + '</span></div>' : '') +
      cfRows +
    '</div>' +
    '<div class="card-actions"></div>';

  // Scoped to this card, so a class is enough; building an id out of the
  // case token would put attacker-influenced text into both markup and a
  // CSS selector for no benefit (tsanetgit/Zendesk_App#111).
  addActionButtons(card.querySelector('.card-actions'), collab);

  // Load and display TSANet notes for this collaboration
  var notesContainer = document.createElement('div');
  notesContainer.id = 'notes-' + collab.token;
  notesContainer.className = 'notes-container';
  notesContainer.innerHTML = '<div class="notes-loading">Loading notes...</div>';
  card.appendChild(notesContainer);
  loadNotes(collab.token, notesContainer, isInbound ? collab.receiveCompanyName : collab.submitCompanyName);

  return card;
}

// ── Note attribution (issue #98) ─────────────────────────────────────────────
// Direction and echo-suppression used to rest on companyName string equality,
// which is ambiguous when two orgs share a display name. Live BETA payloads
// showed a second problem the issue did not anticipate: TSANet posts SYSTEM
// notes (SLA escalations) carrying companyName: null, creatorEmail: null and
// creatorName "SYSTEM". Name equality classifies those as the partner's, so a
// platform notice was being shown as if the partner wrote it.
//
// creatorEmail is the stronger signal because TSANet enforces the domain: the
// Accept endpoint rejects an engineerEmail outside the member's registered
// domain, which is why this app sends settings.tsanet_username. Names are free
// text; registered domains are controlled.
var _ourDomain = null;

function emailDomain(addr) {
  var at = String(addr || '').lastIndexOf('@');
  return at === -1 ? '' : String(addr).slice(at + 1).trim().toLowerCase();
}

function fetchOurDomain(jwt) {
  return fetch(baseUrl() + '/me', {
    headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/json, application/problem+json' }
  }).then(function(r) { return r.ok ? r.json() : null; }).then(function(me) {
    var d = me && me.company && me.company.domain;
    _ourDomain = d ? String(d).trim().toLowerCase() : null;
  }).catch(function() { _ourDomain = null; });
}

// Returns { origin: 'system'|'mine'|'partner'|'unknown', confident: bool }.
// 'unknown' means identity could not be established — callers must fail open
// (show the note) rather than guess, because a wrongly suppressed note is
// invisible while a duplicated one is merely noisy.
function noteOrigin(note, ourCompany) {
  var email = note.creatorEmail;
  var company = note.companyName;
  if (!email && !company && String(note.creatorName || '').toUpperCase() === 'SYSTEM') {
    return { origin: 'system', confident: true };
  }
  var ourDom = _ourDomain || emailDomain(settings.tsanet_username);
  var noteDom = emailDomain(email);
  if (noteDom && ourDom) {
    return { origin: noteDom === ourDom ? 'mine' : 'partner', confident: true };
  }
  if (company && ourCompany) {
    // Fallback: display-name equality, the pre-#98 behaviour. Marked
    // unconfident so echo suppression does not act on it alone.
    return { origin: company === ourCompany ? 'mine' : 'partner', confident: false };
  }
  return { origin: 'unknown', confident: false };
}

// A note's type as {code, name, tag}, or null when the note has none. `type`
// is a NoteTypeSelectionDTO {code, displayName}; anything else, or a blank
// code, reads as untyped. The tag keeps Zendesk's tag characters only.
function noteTypeOf(note) {
  var t = note && note.type;
  var code = t && typeof t === 'object' && typeof t.code === 'string' ? t.code.trim().toLowerCase() : '';
  if (!code) return null;
  var name = typeof t.displayName === 'string' && t.displayName.trim() ? t.displayName.trim() : code;
  return { code: code, name: name, tag: 'tsanet_note_' + code.replace(/[^a-z0-9_]/g, '_') };
}

function noteAuthorLabel(note, ourCompany) {
  var o = noteOrigin(note, ourCompany);
  if (o.origin === 'system') return { icon: '\u2699 ', who: 'TSANet' };
  if (o.origin === 'mine')   return { icon: '\u2197 ', who: 'You' };
  return { icon: '\u2199 ', who: note.companyName || 'Partner' };
}

function loadNotes(token, container, ourCompany) {
  tsanetGet('/collaboration-requests/' + token + '/notes').then(function(notes) {
    if (!notes || !notes.length) {
      container.innerHTML = '<div class="notes-empty">No notes yet.</div>';
      return;
    }
    var html = '<div class="notes-header">Notes (' + notes.length + ')</div>';
    notes.slice().reverse().forEach(function(note) {
      var d = new Date(note.createdAt);
      var dateStr = d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
      var bodyText = note.description ? stripHtml(note.description) : '';
      // Attribution now runs through noteOrigin (#98): creatorEmail domain
      // first, company name as an unconfident fallback, SYSTEM notes labelled
      // as TSANet rather than as the partner.
      var lbl = noteAuthorLabel(note, ourCompany);
      var mine = lbl.who === 'You';
      var who = esc(lbl.who);
      html += '<div class="note-item">' +
        '<div class="note-meta">' + lbl.icon + who + ' · ' + esc(dateStr) + '</div>' +
        '<div class="note-summary">' + esc(stripHtml(note.summary)) + '</div>' +
        (bodyText && bodyText !== stripHtml(note.summary) ? '<div class="note-body">' + esc(bodyText) + '</div>' : '') +
        '</div>';
    });
    container.innerHTML = html;
    // Mirror any new TSANet notes to Zendesk ticket as internal comments
    syncNotesToZendesk(notes, ourCompany);
  }).catch(function() {
    container.innerHTML = '';
    // One fit for all three terminal renders, the same shape doPartnerSearch uses: the
    // catch resolves, so this runs after notes, no-notes and failure alike rather than
    // three call sites a fourth branch could later be added beside.
    //
    // Notes arrive AFTER the panel has been fitted. renderAll builds each card with a
    // "Loading notes..." placeholder, loadCollaborations fits, and only then does this
    // replace the placeholder with the real thread. Measured at the 320px sidebar
    // width, one card is 386px at the placeholder and 510px with two notes, so the
    // panel sat 104px short and clipped the thread mid-note (#191). Same class as the
    // partner-search miss in #188: content that lands after the measurement.
  }).then(fitPanelToContent);
}

// ── Sync TSANet notes → Zendesk internal comments ─────────────────────────────
// Fetches existing ticket comments, finds TSANet notes not yet posted (by marker),
// and adds them as internal notes so agents can see them without opening ZAF.
// Echo suppression (issue #34): a public agent reply is forwarded to TSANet as a
// note by the ZIS flow_forward_comment flow. That note would otherwise mirror back
// here as an internal "[TSANet Note]" comment — a redundant echo of a reply already
// visible in the thread. So we skip a note when it is BOTH self-authored
// (companyName === our member company) AND its text matches an existing PUBLIC
// comment. Gating on self-authored is what prevents data loss: a genuine partner
// note that happens to equal an earlier public comment ("Any update?") is never
// dropped. Notes added via the Add Note action have no matching public comment and
// still mirror as before.
function syncNotesOnce(notes, ourCompany) {
  if (!notes || !notes.length) return Promise.resolve();

  // Normalize text so a TSANet note (HTML-wrapped) compares equal to the plain
  // Zendesk comment body it was forwarded from.
  function normForMatch(s) {
    return stripHtml(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  return getTicketId().then(function(ticketId) {
    // Fetch existing comments to check which notes are already synced
    return getTicketComments(ticketId).then(function(comments) {
      var existingBodies = comments.map(function(c) {
        return c.plain_body || '';
      });
      // Public comment bodies — a note matching one is a forwarded-reply echo (#34).
      var publicBodies = comments
        .filter(function(c) { return c.public; })
        .map(function(c) { return normForMatch(c.plain_body); })
        .filter(Boolean);

      // Filter to only notes not yet in Zendesk, and not echoes of forwarded replies
      var unsyncedNotes = notes.filter(function(note) {
        var marker = 'tsanet-note-id:' + note.id;
        if (existingBodies.some(function(body) { return body.indexOf(marker) !== -1; })) return false;
        // Suppress only OUR OWN forwarded replies (self-authored + matches a public
        // comment). Partner notes are never suppressed, even on a text collision.
        // Suppress an echo only when authorship is established. An unconfident
        // or unknown attribution fails OPEN (note is mirrored): a wrongly
        // suppressed note is invisible, a duplicated one is merely noisy (#98).
        var _o = noteOrigin(note, ourCompany);
        var selfAuthored = _o.origin === 'mine' && _o.confident;
        if (selfAuthored) {
          // Match the note's full text (summary + any distinct description) against
          // public comments — covers both a forwarded reply (summary only) and a
          // ZAF note marked public (summary + details).
          var combined = (note.summary || '') +
            (note.description && note.description !== note.summary ? ' ' + note.description : '');
          var noteText = normForMatch(combined);
          if (noteText && publicBodies.indexOf(noteText) !== -1) return false;
        }
        return true;
      });

      if (!unsyncedNotes.length) return writeNoteTags(ticketId, []);

      // Post each unsynced note as an internal comment, sequentially
      // Type tags (#258) are collected while the notes are written and added
      // only after the last one, so the sidebar reload a tag write causes
      // (ticket.tags.changed) finds every note of this sync already written.
      var pendingTags = [];
      return unsyncedNotes.reduce(function(chain, note) {
        return chain.then(function() {
          var d = new Date(note.createdAt);
          var dateStr = d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'});
          var summary = stripHtml(note.summary || '');
          var description = note.description ? stripHtml(note.description) : '';

          // Same attribution as the sidebar (#98).
          var _lbl = noteAuthorLabel(note, ourCompany);
          var mine = _lbl.who === 'You';
          var who = _lbl.who;
          // #178 Half B: the individual sender's email is already parsed off the
          // note payload and was previously discarded right here — the one
          // surface agents actually read. Only for received notes: our own
          // mirrored notes already say "You".
          if (!mine && note.creatorEmail) {
            who += ' (' + note.creatorEmail + ')';
          }
          // Note Type (#258). The spec: match on `code`, never the display name,
          // and the code set can grow without an API release. The header shows
          // the display name for agents; the marker line carries the code. Once
          // a received typed note is written, the ticket gets the tag
          // tsanet_note_<code> for members' triggers. Untyped notes get neither.
          var nt = noteTypeOf(note);
          var body = '[TSANet Note ' + (mine ? '→ sent' : '← received') +
            (nt ? ' · ' + nt.name : '') + '] ' + who + ' — ' + dateStr
            + '\n\n' + summary;
          if (description && description !== summary) {
            body += '\n\n' + description;
          }
          body += '\n\ntsanet-note-id:' + note.id;
          if (nt) { body += '\ntsanet-note-type:' + nt.code; }
          var typeTag = nt && !mine ? nt.tag : '';

          // #178 Half A: attribute non-self content to the shared partner user
          // when one is configured. 'mine' at ANY confidence keeps the acting
          // agent: misattributing our own note to the partner user is the worse
          // error, and unconfident-mine means name-equality matched. This runs
          // in the logged-in agent's session, which may lack the privilege to
          // set author_id, so a failed write retries once WITHOUT it — losing
          // attribution is acceptable, losing the note is not.
          var authorId = String(settings.shared_author_user_id || '').trim();
          var attachAuthor = /^\d+$/.test(authorId) &&
            noteOrigin(note, ourCompany).origin !== 'mine';
          function mirrorPut(withAuthor) {
            var comment = { body: body, public: false };
            if (withAuthor) { comment.author_id = Number(authorId); }
            return client.request({
              url: '/api/v2/tickets/' + ticketId + '.json',
              type: 'PUT',
              contentType: 'application/json',
              data: JSON.stringify({ ticket: { comment: comment } })
            });
          }
          // Retry without the author ONLY when one was attached: with no author
          // the two requests would be identical, and an ambiguous failure
          // (server committed, response lost) would double-post the note —
          // the marker dedup guards later syncs, not two writes in one run.
          return mirrorPut(attachAuthor).catch(function(e) {
            if (attachAuthor) { return mirrorPut(false); }
            throw e;
          }).then(function() {
            // Only once the note is written.
            if (typeTag && pendingTags.indexOf(typeTag) === -1) pendingTags.push(typeTag);
          }).catch(function(e) {
            console.warn('[TSANet] Note sync failed for note', note.id, e.message);
          });
        });
      }, Promise.resolve()).then(function() {
        return writeNoteTags(ticketId, pendingTags);
      });

    }).catch(function() {}); // silent — best-effort
  }).catch(function() {});
}

// Every comment on the ticket, oldest first, one cursor page of 100 at a time.
// The note dedup reads markers from all of them: with only the first 100, a
// note mirrored later on a long ticket was mirrored again on every sync (#258).
// 50 pages covers Zendesk's 5,000-comment ticket limit.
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

// Note type tags (#258), written after a sync's notes. A separate update per
// tag, because additional_tags is a no-op on this endpoint (see addTicketTag),
// each in its own catch so a failed tag never reads as a failed sync. A tag
// whose write failed is kept and tried again on this sidebar's next sync, while
// the ticket stays open. Only failed writes are kept: a tag that is missing
// from a mirrored note's ticket may have been removed by a member's trigger
// (the QUICK_START example removes it), and adding it back would fire that
// trigger again.
var _noteTagRetry = [];
function writeNoteTags(ticketId, tags) {
  var all = _noteTagRetry.slice();
  tags.forEach(function(t) { if (all.indexOf(t) === -1) all.push(t); });
  _noteTagRetry = [];
  return all.reduce(function(chain, tag) {
    return chain.then(function() {
      return addTicketTag(ticketId, tag).catch(function(e) {
        if (_noteTagRetry.indexOf(tag) === -1) _noteTagRetry.push(tag);
        console.warn('[TSANet] Note type tag failed:', tag, e && e.message);
      });
    });
  }, Promise.resolve());
}

// One sync at a time (#258). Two syncs running together each read the ticket's
// comments before the other writes, so both mirror the same note. Seen on a test
// instance: the reload after Add Note overlapped a late ticket.tags.changed
// reload. Calls are queued and run in order, each after the previous one has
// written its comments and tags, so each reads what the one before it wrote.
// loadNotes calls this once per collaboration on the ticket, with that case's
// notes and company, so every queued call runs; none replaces another.
var _noteSyncChain = Promise.resolve();
function syncNotesToZendesk(notes, ourCompany) {
  _noteSyncChain = _noteSyncChain
    .then(function() { return syncNotesOnce(notes, ourCompany); })
    .catch(function() {});
}

// ── Action RBAC (issue #97) ──────────────────────────────────────────────────
// Defense-in-depth / UX only, NOT a security boundary: this app runs in the
// agent's browser, so a determined agent can call the TSANet API directly no
// matter which buttons render. The real authorization boundary is the TSANet
// Connect API and its credential. This gate keeps unauthorized roles from
// invoking actions through the UI.
function agentMayAct() {
  var conf = (settings.allowed_action_roles || '').trim();
  if (!conf) return true;              // unset (default): all agents may act
  if (agentRole === null) return false; // role not loaded yet: deny until known
  var allowed = conf.split(',').map(function(r) { return r.trim().toLowerCase(); })
                    .filter(function(r) { return r.length > 0; });
  return allowed.indexOf(String(agentRole).toLowerCase()) !== -1;
}

function addActionButtons(el, collab) {
  if (!agentMayAct()) {
    var note = document.createElement('div');
    note.className = 'rbac-note';
    note.style.cssText = 'font-size:11px;color:#68737d;padding:2px 0;';
    note.textContent = 'TSANet actions are limited to authorized roles.';
    el.appendChild(note);
    return;
  }
  var s = collab.status, d = collab.direction, t = collab.token;
  function btn(label, cls, fn) {
    var b = document.createElement('button');
    b.className = 'btn-action' + (cls ? ' ' + cls : '');
    b.textContent = label;
    b.onclick = function() { fn(t); };
    el.appendChild(b);
  }
  if (s === 'OPEN'        && d === 'INBOUND')  { btn('Accept', 'primary', handleAccept); btn('Req Info', '', handleRequestInfo); btn('Reject', 'danger', handleReject); btn('Add Note', '', handleAddNote); }
  if (s === 'INFORMATION' && d === 'INBOUND')  { btn('Accept', 'primary', handleAccept); btn('Reject', 'danger', handleReject); btn('Add Note', '', handleAddNote); }
  if (s === 'INFORMATION' && d === 'OUTBOUND') { btn('Respond Now', 'primary', handleRespondInfo); btn('Add Note', '', handleAddNote); }
  if (s === 'ACCEPTED' && d === 'OUTBOUND')    { btn('Add Note', '', handleAddNote); btn('Close', 'danger', handleClose); }
  if (s === 'ACCEPTED' && d === 'INBOUND')     { btn('Add Note', '', handleAddNote); }
  if (s === 'OPEN'        && d === 'OUTBOUND') btn('Add Note', '', handleAddNote);
}

// ── Sync Inbound Cases ────────────────────────────────────────────────────────
function syncInboundCases() {
  var btn = document.getElementById('btn-sync-inbound');
  btn.disabled = true;
  btn.textContent = 'Syncing...';

  // Refresh the case currently in view too — clicking sync should pull the latest
  // notes/status for what the agent is looking at, not only scan for new inbound.
  loadCollaborations();

  // v2 because GET /v1/collaboration-requests is deprecated with x-sunset
  // 2027-07-31. The /list form is the one to use: it returns a plain array
  // like v1 did, where GET /v2/collaboration-requests wraps results in a
  // PagedResponse and would put pagination into a polling loop for no gain.
  tsanetGet('/collaboration-requests/list?type=INBOUND', 'v2').then(function(cases) {
    var open = (cases || []).filter(function(c) {
      return c.status === 'OPEN' || c.status === 'INFORMATION';
    });

    if (!open.length) {
      showSuccess('No open inbound cases in TSANet.');
      btn.disabled = false; btn.textContent = '\u2199 Sync Inbound';
      return;
    }

    // Check which tokens already have a Zendesk ticket
    Promise.all(open.map(function(collab) {
      return client.request({
        url: '/api/v2/search.json?query=custom_field_' + settings.field_id_token + ':' + collab.token + '&type=ticket',
        type: 'GET'
      }).then(function(res) {
        return { collab: collab, exists: res.count > 0 };
      });
    })).then(function(checked) {
      var toCreate = checked.filter(function(r) { return !r.exists; });

      if (!toCreate.length) {
        showSuccess('All ' + open.length + ' inbound case(s) already have tickets.');
        btn.disabled = false; btn.textContent = '\u2199 Sync Inbound';
        return;
      }

      // Create a Zendesk ticket for each missing case
      Promise.all(toCreate.map(function(r) {
        var c = r.collab;
        var zdPriority = c.priority === 'HIGH' ? 'urgent' : c.priority === 'MEDIUM' ? 'normal' : 'low';
        return client.request({
          url: '/api/v2/tickets.json',
          type: 'POST',
          contentType: 'application/json',
          data: JSON.stringify({
            ticket: {
              subject: 'TSANet Inbound from ' + c.submitCompanyName + ': ' + c.summary,
              description: 'Inbound TSANet Collaboration Request.\n\nFrom: ' + c.submitCompanyName +
                '\nPriority: ' + c.priority + '\nToken: ' + c.token +
                '\n\n' + (c.description || ''),
              priority: zdPriority,
              tags: ['tsanet_inbound', 'tsanet_status_open'],
              comment: {
                body: '\u2b05\ufe0f Inbound TSANet Collaboration Request from ' + c.submitCompanyName +
                  '.\n\nPriority: ' + c.priority + '\nToken: ' + c.token +
                  '\n\nTo respond, set the TSANet Action field (Accept / Request Info / Reject) and submit the ticket, or use the TSANet Connect app in the sidebar.',
                public: false
              },
              custom_fields: [
                { id: parseInt(settings.field_id_token),   value: c.token },
                { id: parseInt(settings.field_id_status),  value: 'tsanet_status_open' },
                { id: parseInt(settings.field_id_partner), value: c.submitCompanyName }
              ]
            }
          })
        });
      })).then(function() {
        showSuccess('\u2705 Created ' + toCreate.length + ' ticket(s) for inbound cases.');
        btn.disabled = false; btn.textContent = '\u2199 Sync Inbound';
      }).catch(function(err) {
        showError('Ticket creation failed: ' + (err.message || String(err)));
        btn.disabled = false; btn.textContent = '\u2199 Sync Inbound';
      });

    }).catch(function(err) {
      showError('Search failed: ' + (err.message || String(err)));
      btn.disabled = false; btn.textContent = '\u2199 Sync Inbound';
    });

  }).catch(function(err) {
    showError('TSANet fetch failed: ' + (err.message || String(err)));
    btn.disabled = false; btn.textContent = '\u2199 Sync Inbound';
  });
}

// ── Button listeners (wired inline — DOM is always ready when ZAF loads) ─────
var _searchTimer;

document.getElementById('modal-ok').addEventListener('click', function() {
  var inp = document.getElementById('modal-input');
  var inp2 = document.getElementById('modal-input2');
  var wrap2 = document.getElementById('modal-input2-wrap');
  var value = inp.style.display !== 'none' ? inp.value.trim() : true;
  var value2 = (wrap2 && wrap2.style.display !== 'none') ? inp2.value.trim() : null;
  var pubWrap = document.getElementById('modal-public-wrap');
  var visibility = 'internal';
  if (pubWrap && pubWrap.style.display !== 'none') {
    var sel = pubWrap.querySelector('input[name="modal-visibility"]:checked');
    visibility = sel ? sel.value : 'internal';
  }
  var typeCode = chosenNoteType(visibility);
  var cb = _modalCb;
  _modalCb = null;
  document.getElementById('tsanet-modal').style.display = 'none';
  if (cb) cb(value, value2, visibility, typeCode);
});

// The Type list shows only while Partner only is selected (#258).
document.getElementById('modal-public-wrap').addEventListener('change', syncNoteTypeChoice);

document.getElementById('modal-cancel').addEventListener('click', function() {
  _modalCb = null;
  document.getElementById('tsanet-modal').style.display = 'none';
});

document.getElementById('btn-sync-inbound').addEventListener('click', syncInboundCases);

// Compact-bar "+ New" (shown on no-token tickets). Wired here, not via an inline
// onclick attribute — inline event handlers are blocked by the ZAF iframe CSP and
// silently do nothing. enterNewCollaboration is a hoisted function declaration below.
document.getElementById('btn-compact-new').addEventListener('click', enterNewCollaboration);

document.getElementById('btn-new-collab').addEventListener('click', function() {
  var d = document.getElementById('new-collab-dialog');
  d.style.display = d.style.display === 'none' ? 'block' : 'none';
  if (d.style.display === 'block') {
    document.getElementById('partner-search-input').value = '';
    document.getElementById('partner-results').innerHTML = '';
    document.getElementById('collab-form').style.display = 'none';
    selectedPartner = null; currentForm = null;
  }
  // Both directions: opening adds the dialog's height, closing gives it back.
  fitPanelToContent();
});

// Called from compact-bar "+ New" button on non-TSANet tickets.
// Expands the panel to full height and opens the New Collaboration dialog.
function enterNewCollaboration() {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  show('compact-bar', false);
  show('btn-new-collab', true);
  show('btn-sync-inbound', true);
  show('tsanet-notice', true);
  show('empty-state', true);
  var d = document.getElementById('new-collab-dialog');
  d.style.display = 'block';
  document.getElementById('partner-search-input').value = '';
  document.getElementById('partner-results').innerHTML = '';
  document.getElementById('collab-form').style.display = 'none';
  selectedPartner = null; currentForm = null;
  // After the dialog is shown, not before: the old call sat above these lines and
  // measured the collapsed panel, which is the other half of why it needed a constant.
  fitPanelToContent();
}

document.getElementById('partner-search-input').addEventListener('input', function() {
  clearTimeout(_searchTimer);
  var q = this.value.trim();
  if (q.length < 2) { document.getElementById('partner-results').innerHTML = ''; return; }
  _searchTimer = setTimeout(function() { doPartnerSearch(q); }, 350);
});

// Every branch here changes how tall the panel needs to be, and none of them used to
// say so (tsanetgit/Zendesk_App#188). The dialog was fitted when it opened, holding an
// empty results list, and then the results rendered into it: measured at the 320px
// sidebar width, four results need 435px against a panel still sitting at 347.
// #partner-results caps itself at 150px and scrolls internally past that, which is
// deliberate, but the panel was never grown to hold even the first 150.
function doPartnerSearch(q) {
  var res = document.getElementById('partner-results');
  res.innerHTML = '<div style="padding:6px;color:#68737d;font-size:12px;">Searching...</div>';
  // The placeholder is a state the agent actually sees, so it is fitted too.
  fitPanelToContent();
  return tsanetGet('/partners/' + encodeURIComponent(q)).then(function(partners) {
    res.innerHTML = '';
    if (!partners || !partners.length) {
      res.innerHTML = '<div style="padding:6px;color:#68737d;font-size:12px;">No results.</div>';
      return;
    }
    partners.forEach(function(p) {
      var item = document.createElement('div');
      item.className = 'partner-result';
      item.textContent = p.label || p.companyName;
      item.onclick = function() { selectPartner(p, item); };
      res.appendChild(item);
    });
  }).catch(function(err) {
    res.innerHTML = '<div style="padding:6px;color:#cc3340;font-size:12px;">Search failed: ' + esc(err.message) + '</div>';
    // One fit for all three terminal renders. The catch resolves, so the fit below
    // runs after results, no-results and failure alike, rather than three call sites
    // that a fourth branch could later be added beside without one.
  }).then(fitPanelToContent);
}

function selectPartner(partner, itemEl) {
  var items = document.querySelectorAll('.partner-result');
  for (var i = 0; i < items.length; i++) items[i].classList.remove('selected');
  itemEl.classList.add('selected');
  selectedPartner = partner;
  // Commit the selection in the UI: reflect the chosen partner in the search box
  // and close the results dropdown. Without this the list stays open over the
  // form and the input never updates, so the selection gives no visible
  // confirmation — and each re-click re-runs this handler and wipes the form
  // (form.innerHTML = '' below), which reads as the form "resetting".
  document.getElementById('partner-search-input').value = partner.label || partner.companyName || '';
  document.getElementById('partner-results').innerHTML = '';
  var form = document.getElementById('collab-form');
  form.style.display = 'none'; form.innerHTML = '';
  var url = partner.departmentId
    ? '/forms/department/' + partner.departmentId
    : '/forms/company/' + partner.companyId;
  tsanetGet(url).then(function(formData) {
    currentForm = formData;
    // Shown BEFORE it is rendered, because renderCollabForm ends by fitting the panel
    // and the form was still display:none here, so that fit measured a panel without
    // the form in it. Same mistake as the pre-#183 enterNewCollaboration, which asked
    // for a height above the lines that changed what the height should be. Found while
    // fixing the two states named in tsanetgit/Zendesk_App#188; this is the third.
    form.style.display = 'block';
    renderCollabForm(formData);
  }).catch(function(err) { showError('Form load failed: ' + err.message); });
}

function renderCollabForm(formData) {
  var form = document.getElementById('collab-form');
  form.innerHTML = '';
  if (formData.adminNote) {
    var n = document.createElement('div'); n.className = 'admin-note';
    n.innerHTML = '<strong>Partner instructions:</strong> ' + sanitizeHtml(formData.adminNote);
    form.appendChild(n);
  }
  addFormField(form, 'Priority', '<select id="form-priority"><option value="HIGH">HIGH (P1)</option><option value="MEDIUM" selected>MEDIUM (P2)</option><option value="LOW">LOW (P3)</option></select>');
  addFormField(form, 'Problem Summary *', '<input type="text" id="form-summary" required />');
  addFormField(form, 'Problem Description *', '<textarea id="form-description" required></textarea>');
  (formData.customFields || []).forEach(function(f) {
    var fid = safeFieldId(f.fieldId);
    if (fid === null) {
      // Rendered visibly rather than skipped: the field still exists on the
      // partner's form, and an agent silently missing one is worse than an
      // agent told this one could not be shown.
      addFormField(form, f.label + (f.required ? ' *' : ''),
                   '<em class="cf-unavailable">Unavailable: this partner form field has an unusable id.</em>');
      return;
    }
    if (f.type === 'SELECT') {
      // Picklist values: prefer the structured selections[] array (FieldMetadataDTO);
      // otherwise parse the options string. TSANet delimits options with newlines
      // (CRLF), so split on newlines first and fall back to commas for any legacy
      // comma-delimited form.
      var optValues;
      if (Array.isArray(f.selections) && f.selections.length) {
        optValues = f.selections.map(function(s) { return s && s.value != null ? String(s.value).trim() : ''; }).filter(Boolean);
      } else {
        var rawOpts = f.options || '';
        optValues = rawOpts.split(/\r\n|\r|\n/).map(function(o) { return o.trim(); }).filter(Boolean);
        if (optValues.length <= 1) optValues = rawOpts.split(',').map(function(o) { return o.trim(); }).filter(Boolean);
      }
      var opts = optValues
        .map(function(o) { return '<option value="' + esc(o) + '">' + esc(o) + '</option>'; }).join('');
      addFormField(form, f.label + (f.required ? ' *' : ''), '<select id="cf-' + fid + '"><option value="">Select...</option>' + opts + '</select>');
    } else {
      addFormField(form, f.label + (f.required ? ' *' : ''), '<input type="text" id="cf-' + fid + '" />');
    }
  });
  var actions = document.createElement('div'); actions.className = 'form-actions';
  actions.innerHTML = '<button class="btn-cancel" id="btn-cancel-form">Cancel</button><button class="btn-submit" id="btn-submit-collab">Submit</button>';
  form.appendChild(actions);
  document.getElementById('btn-cancel-form').onclick = function() {
    document.getElementById('new-collab-dialog').style.display = 'none';
    fitPanelToContent();
  };
  document.getElementById('btn-submit-collab').onclick = handleSubmit;
  // The form has just been built from the partner's process form, so its height is
  // only knowable now. This is the case EDB reported: a single-field form used to sit
  // in a 600px pane and still need scrolling.
  fitPanelToContent();
}

// A partner-supplied fieldId is interpolated into an id attribute that goes
// through innerHTML, and is then read back with getElementById. Those two have
// to agree, which is why this rejects rather than escapes: esc() output would
// not match the raw value at lookup, and an id is not a safe place for
// arbitrary text either way.
//
// FieldMetadataDTO.fieldId is typed integer/int64 in the TSANet spec. That is
// the partner's promise about their own process form, not a local guarantee,
// and every sibling value in this block is already escaped
// (tsanetgit/Zendesk_App#154).
function safeFieldId(v) {
  var s = String(v == null ? '' : v).trim();
  // Deliberately not parseInt: parseInt('12"><img>') returns 12 and would let
  // a mismatched id through as if it had been validated.
  return /^[0-9]+$/.test(s) ? s : null;
}

function addFormField(container, label, html) {
  var d = document.createElement('div'); d.className = 'form-field';
  d.innerHTML = '<label>' + esc(label) + '</label>' + html;
  container.appendChild(d);
}

function handleSubmit() {
  var summary     = (document.getElementById('form-summary')     || {}).value || '';
  var description = (document.getElementById('form-description') || {}).value || '';
  var priority    = (document.getElementById('form-priority')    || {}).value || 'MEDIUM';
  summary = summary.trim(); description = description.trim();
  if (!summary || !description) { alert('Please fill in Summary and Description.'); return; }

  var btn = document.getElementById('btn-submit-collab');
  btn.disabled = true; btn.textContent = 'Submitting...';

  var customFields = (currentForm && currentForm.customFields || []).map(function(f) {
    // Same validator as the render side, so the lookup can only ever ask for
    // an id that was actually written.
    var fid = safeFieldId(f.fieldId);
    var el  = fid === null ? null : document.getElementById('cf-' + fid);
    return Object.assign({}, f, { value: el ? el.value : '' });
  });

  client.get(['ticket.id', 'currentUser']).then(function(d) {
    var ticketId = d['ticket.id'];
    var agent    = d['currentUser'] || {};
    var payload = {
      documentId:              currentForm && currentForm.documentId,
      internalCaseNumber:      String(ticketId),
      problemSummary:          summary,
      problemDescription:      description,
      priority:                priority,
      testSubmission:          (settings.tsanet_env || 'BETA') === 'BETA',
      // submitterContactDetails is the submitting agent, not the ticket requester
      // (the customer). TSANet validates this email against the member's registered
      // domain, so the customer's address is rejected. settings.tsanet_username is
      // always domain-valid — same rule and fix as handleAccept's engineerEmail.
      submitterContactDetails: {
        name:  agent.name || '',
        email: settings.tsanet_username
      },
      customFields: customFields
    };
    if (selectedPartner && selectedPartner.departmentId) payload.receiverDepartmentId = selectedPartner.departmentId;
    else if (selectedPartner) payload.receiverCompanyId = selectedPartner.companyId;

    return tsanetPost('/collaboration-requests', payload).then(function(created) {
      // THE CASE NOW EXISTS AND THE PARTNER ALREADY HAS IT. Everything below is
      // bookkeeping on the member's own ticket, and none of it can un-create the
      // case, so none of it may reach the outer .catch. That catch renders "Submit
      // failed" beside a dialog still populated with this exact payload, and the
      // natural response to that is to press Submit again — which opens a SECOND
      // collaboration request to the partner (tsanetgit/Zendesk_App#169). That is the
      // same member-visible duplicate class #148 and #149 exist to remove, reached
      // from the outbound side instead of the inbound one.
      //
      // Closing the dialog here, on the line after the case is created, is what makes
      // the resend unavailable rather than merely discouraged.
      document.getElementById('new-collab-dialog').style.display = 'none';
      fitPanelToContent();
      return client.request({ url: '/api/v2/tickets/' + ticketId + '.json', type: 'GET' }).then(function(d2) {
        var cf2 = d2.ticket.custom_fields || [];
        var mf = cf2.find(function(f) { return String(f.id) === String(settings.field_id_tokens_multi); });
        var existingRaw = (mf && mf.value) ? mf.value : '[]';
        var existing = [];
        try { existing = JSON.parse(existingRaw); } catch(e) {}
        if (existing.indexOf(created.token) === -1) existing.push(created.token);
        return writeFields(ticketId, [
          { id: settings.field_id_token,        value: created.token },
          { id: settings.field_id_tokens_multi, value: JSON.stringify(existing) },
          { id: settings.field_id_status,       value: 'tsanet_status_open' }
        ]).then(function() {
          // Tag the originating ticket so outbound cases are filterable in a View
          // (mirrors the tsanet_inbound tag set on inbound ticket creation).
          //
          // This is a ticket the member already owned, so its tags are theirs. The
          // comment that stood here reasoned correctly about the hazard and then
          // picked the method that causes it: POST /tags.json is documented as "Add
          // Tags" but replaces the whole set, so every outbound case opened from a
          // support ticket wiped that ticket's tags (tsanetgit/Zendesk_App#165).
          // addTicketTag writes the union under safe_update; see its comment.
          return addTicketTag(ticketId, 'tsanet_outbound');
        });
      }).then(function() {
        showSuccess('Collaboration request submitted!');
      }, function(err) {
        // Partial success, and the difference from a failed submit is the whole point:
        // the request reached the partner, only this ticket's own record of it did
        // not. Name the token so the case is recoverable by hand, and say plainly not
        // to resend, because the obvious reading of any red banner here is "it did not
        // go through".
        showError('Collaboration request submitted, but this ticket could not be ' +
                  'updated: ' + (err.message || String(err)) + ' The case exists under ' +
                  'token ' + created.token + '. Do NOT submit again, the partner ' +
                  'already has this request. Use Sync Inbound or reload the ticket ' +
                  'to pick it up.');
      }).then(function() {
        return loadCollaborations();
      }).catch(function(err) {
        // Says something rather than nothing. An empty handler here would swallow the
        // outcome entirely: no banner at all, dialog closed, case created — which reads
        // to the agent as an ordinary success and is the one outcome worse than a wrong
        // label, because it carries no signal to act on. Still never "Submit failed".
        showError('Collaboration request submitted (token ' + (created && created.token) +
                  '), but the panel could not be refreshed: ' + (err && (err.message || err)) +
                  '. Do NOT submit again, the partner already has this request. Reload ' +
                  'the ticket to see it.');
        // Defence in depth, and honestly labelled as such: loadCollaborations has its
        // own terminal .catch today and always resolves, so nothing currently reaches
        // here. It exists so that a later change making the refresh reject cannot
        // resurrect this issue by falling through to the outer catch and relabelling a
        // created case as "Submit failed".
      });
    });
  }).catch(function(err) {
    // Reachable only BEFORE the case is created: client.get, the payload build, or
    // the POST itself. Everything after creation is handled above, so this message
    // now means what it says.
    btn.disabled = false; btn.textContent = 'Submit';
    showError('Submit failed: ' + (err.message || String(err)));
  });
}

// ── Modal helpers ─────────────────────────────────────────────────────────────
// ZAF runs in a cross-origin iframe — prompt() and confirm() are blocked by
// the browser sandbox and always return null/false. Use these modal helpers instead.
function showPrompt(msg, callback, defaultValue) {
  _modalCb = callback;
  document.getElementById('modal-msg').textContent = msg;
  document.getElementById('modal-input1-label').textContent = '';
  document.getElementById('modal-input1-label').style.display = 'none';
  var inp = document.getElementById('modal-input');
  inp.value = defaultValue || '';
  inp.style.display = 'block';
  var wrap2 = document.getElementById('modal-input2-wrap');
  wrap2.style.display = 'none';
  document.getElementById('modal-input2').value = '';
  var pubWrap = document.getElementById('modal-public-wrap');
  if (pubWrap) pubWrap.style.display = 'none';
  document.getElementById('tsanet-modal').style.display = 'block';
  // Select a prefilled value so typing replaces it instead of appending.
  setTimeout(function() { inp.focus(); if (inp.value) inp.select(); }, 30);
}

function showPrompt2(msg, label1, label2, callback) {
  _modalCb = callback;
  document.getElementById('modal-msg').textContent = msg;
  var lbl1 = document.getElementById('modal-input1-label');
  lbl1.textContent = label1;
  lbl1.style.display = 'block';
  var inp = document.getElementById('modal-input');
  inp.value = '';
  inp.style.display = 'block';
  var lbl2 = document.getElementById('modal-input2-label');
  lbl2.textContent = label2;
  var wrap2 = document.getElementById('modal-input2-wrap');
  wrap2.style.display = 'block';
  document.getElementById('modal-input2').value = '';
  // Note modal: offer the visibility choice (internal / partner-only / public; default internal).
  var pubWrap = document.getElementById('modal-public-wrap');
  if (pubWrap) {
    pubWrap.style.display = 'block';
    var def = pubWrap.querySelector('input[name="modal-visibility"][value="internal"]');
    if (def) def.checked = true;
    fillNoteTypeChoice();
  }
  document.getElementById('tsanet-modal').style.display = 'block';
  setTimeout(function() { inp.focus(); }, 30);
}

// Note type on send (#258): Partner only notes can carry a type from
// GET /v1/note-types (the set can grow, so it isn't hard-coded), `public`
// included. The type travels with the visibility choice and doesn't replace it:
// a Partner only note typed `public` is still hidden from this ticket's end
// customer, and a Public note is still typed `public` by the comment forwarder.
// On failure the list stays hidden and no type is sent, as before #258.
var _noteTypes = null;
function loadNoteTypes() {
  if (!_noteTypes) {
    _noteTypes = tsanetGet('/note-types').then(function(list) {
      var types = (Array.isArray(list) ? list : []).filter(function(t) {
        return t && typeof t.code === 'string' && t.code.trim();
      });
      // An empty or malformed list is not kept either: the next dialog asks again.
      if (!types.length) _noteTypes = null;
      return types;
    }).catch(function() { _noteTypes = null; return []; });
  }
  return _noteTypes;
}
function fillNoteTypeChoice() {
  var sel = document.getElementById('modal-note-type');
  if (!sel) return;
  sel.innerHTML = '';
  syncNoteTypeChoice();
  loadNoteTypes().then(function(types) {
    sel.innerHTML = '';
    types.forEach(function(t) {
      var o = document.createElement('option');
      o.value = t.code.trim();
      o.textContent = (typeof t.displayName === 'string' && t.displayName.trim()) || t.code.trim();
      if (o.value.toLowerCase() === 'partner') o.selected = true;
      sel.appendChild(o);
    });
    syncNoteTypeChoice();
  });
}
function syncNoteTypeChoice() {
  var wrap = document.getElementById('modal-type-wrap');
  var sel = document.getElementById('modal-note-type');
  var pubWrap = document.getElementById('modal-public-wrap');
  var checked = pubWrap && pubWrap.querySelector('input[name="modal-visibility"]:checked');
  if (!wrap) return;
  var want = checked && checked.value === 'partner' && sel && sel.options && sel.options.length ? 'block' : 'none';
  // The list changes the dialog's height, also when it appears after the
  // note-types request resolves, so the panel is refit (the #188 class).
  if (wrap.style.display !== want) { wrap.style.display = want; fitPanelToContent(); }
}
function chosenNoteType(visibility) {
  if (visibility !== 'partner') return null;
  var wrap = document.getElementById('modal-type-wrap');
  var sel = document.getElementById('modal-note-type');
  return wrap && wrap.style.display !== 'none' && sel && sel.value ? sel.value : null;
}

function showConfirm(msg, callback) {
  _modalCb = callback;
  document.getElementById('modal-msg').textContent = msg;
  document.getElementById('modal-input1-label').style.display = 'none';
  document.getElementById('modal-input').style.display = 'none';
  document.getElementById('modal-input2-wrap').style.display = 'none';
  var pubWrap = document.getElementById('modal-public-wrap');
  if (pubWrap) pubWrap.style.display = 'none';
  document.getElementById('tsanet-modal').style.display = 'block';
}

// ── Action Handlers ───────────────────────────────────────────────────────────
function handleAccept(token) {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  // The ticket id rides silently as caseNumber — the sidebar runs on the inbound
  // ticket, so it IS the internal case number and agents no longer type or see it.
  // A failed lookup must not block Accept; it degrades to an empty caseNumber.
  getTicketId().catch(function() { return ''; }).then(function(tid) {
    showPrompt('Additional Instructions (optional):', function(instructions) {
      // TSANet requires engineerEmail to match the company's registered domain.
      // settings.tsanet_username is always domain-valid; use it as the email.
      // Pull the agent's display name for context only (no domain restriction on name).
      client.get('currentUser').then(function(d) {
        var agent = d.currentUser || {};
        return tsanetPost('/collaboration-requests/' + token + '/approval', {
          engineerEmail: settings.tsanet_username,
          engineerName:  agent.name || '',
          caseNumber:    tid ? String(tid) : '',
          nextSteps:     instructions || 'Accepted.'
        });
      }).then(function() { showSuccess('Accepted.'); loadCollaborations(); })
        .catch(function(e) { showError('Accept failed: ' + e.message); });
    });
  });
}
function handleReject(token) {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  showPrompt('Reason for rejection:', function(reason) {
    if (!reason) return;
    tsanetPost('/collaboration-requests/' + token + '/rejection', { reason: reason })
      .then(function() { showSuccess('Rejected.'); loadCollaborations(); })
      .catch(function(e) { showError('Reject failed: ' + e.message); });
  });
}
function handleRequestInfo(token) {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  showPrompt('What information do you need?', function(info) {
    if (!info) return;
    tsanetPost('/collaboration-requests/' + token + '/information-request', { requestedInformation: info })
      .then(function() { showSuccess('Info request sent.'); loadCollaborations(); })
      .catch(function(e) { showError('Request info failed: ' + e.message); });
  });
}
function handleRespondInfo(token) {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  showPrompt('Provide the requested information:', function(r) {
    if (!r) return;
    tsanetPost('/collaboration-requests/' + token + '/information-response', { requestedInformation: r })
      .then(function() { showSuccess('Response submitted.'); loadCollaborations(); })
      .catch(function(e) { showError('Respond failed: ' + e.message); });
  });
}
function handleClose(token) {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  showConfirm('Close this collaboration? This cannot be undone.', function(confirmed) {
    if (!confirmed) return;
    tsanetPost('/collaboration-requests/' + token + '/closure', {})
      .then(function() { showSuccess('Closed.'); loadCollaborations(); })
      .catch(function(e) { showError('Close failed: ' + e.message); });
  });
}
function handleAddNote(token) {
  if (!agentMayAct()) { showError('Your Zendesk role is not authorized for TSANet actions.'); return; }
  showPrompt2('Add a note:', 'Subject', 'Details', function(subject, details, visibility, typeCode) {
    if (!subject) return;
    if (visibility === 'public') {
      // Public: post a public Zendesk reply only. The #35 trigger forwards it to
      // the partner as a single TSANet note (fires on inbound + outbound). No
      // explicit /notes here — doing both double-sent to the partner (issue #38).
      // The note mirror suppresses the internal echo (self-authored + matches this
      // public comment, issue #34).
      postNoteComment(subject, details, true)
        .then(function() { showSuccess('Note added (public).'); loadCollaborations(); })
        .catch(function(e) { showError('Note failed: ' + e.message); });
    } else if (visibility === 'partner') {
      // Partner-only (#56): send to the TSANet partner via the API but do NOT post a
      // public Zendesk reply, so the end customer never sees it. The note mirrors back
      // as an internal comment on the next sync (partner sees it; customer does not).
      sendPartnerNote(token, subject, details, typeCode)
        .then(function() { showSuccess('Note sent to partner (hidden from customer).'); loadCollaborations(); })
        .catch(function(e) { showError('Note failed: ' + e.message); });
    } else {
      // Internal: stays in Zendesk only — NOT propagated to the TSANet webapp.
      postNoteComment(subject, details, false)
        .then(function() { showSuccess('Internal note added.'); })
        .catch(function(e) { showError('Note failed: ' + e.message); });
    }
  });
}

// Partner-only note (#56): POST the note to TSANet directly, without writing any
// public Zendesk comment, so it reaches the partner but not the end customer. The
// note mirrors back internally on the next sync (not suppressed — it matches no
// public comment). summary = subject, description = details (the #63 convention).
// priority is omitted: the existing /notes paths (field-action Add Note and the #34
// public-comment forwarder) post without priority successfully, so runtime does not
// require it despite the spec marking it required. typeCode (#258) is a code
// from GET /v1/note-types, sent as { code }; none means no type is sent.
function sendPartnerNote(token, subject, details, typeCode) {
  var body = { summary: subject };
  if (details) body.description = details;
  if (typeCode) body.type = { code: typeCode };
  return tsanetPost('/collaboration-requests/' + token + '/notes', body);
}

// Write a note's text as a Zendesk comment — public (visible to the end customer)
// or internal (agent-only). Public notes carry no tsanet-note-id marker; the
// mirror's self-authored + public-comment-match suppression (issue #34) dedups them.
function postNoteComment(subject, details, isPublic) {
  return getTicketId().then(function(ticketId) {
    var body = subject;
    if (details && details !== subject) body += '\n\n' + details;
    return client.request({
      url: '/api/v2/tickets/' + ticketId + '.json',
      type: 'PUT',
      contentType: 'application/json',
      data: JSON.stringify({ ticket: { comment: { body: body, public: isPublic } } })
    });
  });
}

// ── UI Helpers ────────────────────────────────────────────────────────────────
function show(id, on) {
  var el = document.getElementById(id);
  if (!el) return;
  if (!on) { el.style.display = 'none'; return; }
  // Elements that require display:flex
  var flexIds = { 'loading': true, 'tsanet-notice': true };
  el.style.display = flexIds[id] ? 'flex' : 'block';
}
function showInfoBanner(msg, onRespond) {
  document.getElementById('info-msg').textContent = msg || 'The partner has requested more information.';
  var oldBtn = document.getElementById('btn-respond-now');
  var newBtn = oldBtn.cloneNode(true);
  oldBtn.parentNode.replaceChild(newBtn, oldBtn);
  newBtn.onclick = onRespond;
  newBtn.style.display = agentMayAct() ? '' : 'none';
  show('info-banner', true);
}
function hideInfoBanner() { show('info-banner', false); }
function showError(msg) {
  var el = document.getElementById('error-banner');
  el.textContent = msg; el.style.display = 'block';
  el.style.background = '#fff0f0'; el.style.borderColor = '#cc3340'; el.style.color = '#cc3340';
  show('loading', false);
  setTimeout(function() { el.style.display = 'none'; }, 10000);
}
function showSuccess(msg) {
  var el = document.getElementById('error-banner');
  el.textContent = msg; el.style.display = 'block';
  el.style.background = '#edf7ed'; el.style.borderColor = '#1a7a3a'; el.style.color = '#1a7a3a';
  setTimeout(function() {
    el.style.display = 'none';
    el.style.background = '#fff0f0'; el.style.borderColor = '#cc3340'; el.style.color = '#cc3340';
  }, 4000);
}
function slaDisplay(respondBy) {
  if (!respondBy) return { label: '—', css: '' };
  var rem = new Date(respondBy) - Date.now();
  if (rem <= 0) return { label: 'SLA BREACHED', css: 'sla-breach' };
  var h = Math.floor(rem / 3600000), m = Math.floor((rem % 3600000) / 60000);
  return { label: (h > 0 ? h + 'h ' : '') + m + 'm remaining', css: rem < 1800000 ? 'sla-red' : rem < 3600000 ? 'sla-amber' : 'sla-green' };
}
function esc(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// Render partner-authored adminNote HTML safely. Allowlists a small set of
// formatting tags, strips everything else (scripts, event handlers, styles,
// inline CSS), and forces links to open in a new tab with noopener. Anything
// outside the allowlist is unwrapped to its text content rather than dropped.
function sanitizeHtml(html) {
  if (!html) return '';
  var ALLOWED = { P:1, BR:1, STRONG:1, B:1, EM:1, I:1, U:1, UL:1, OL:1, LI:1, A:1, SPAN:1 };
  var doc = new DOMParser().parseFromString(String(html), 'text/html');
  (function clean(node) {
    var child = node.firstChild;
    while (child) {
      var next = child.nextSibling;
      if (child.nodeType === 1) {            // element
        clean(child);                        // sanitize descendants first
        // hasOwnProperty, not a bare lookup: ALLOWED is an object literal, so
        // `ALLOWED[tag]` also finds Object.prototype's members. HTML element
        // tagNames are uppercased and miss them, but FOREIGN content is
        // case-preserving — <svg><constructor> gives tagName 'constructor',
        // which resolves to Object.prototype.constructor and reads as allowed
        // (tsanetgit/Zendesk_App#156). An allowlist that answers yes for a
        // name nobody put in it is not an allowlist.
        if (Object.prototype.hasOwnProperty.call(ALLOWED, child.tagName)) {
          var attrs = Array.prototype.slice.call(child.attributes);
          for (var i = 0; i < attrs.length; i++) {
            var name = attrs[i].name.toLowerCase();
            if (child.tagName === 'A' && name === 'href') {
              if (!/^https?:\/\//i.test(child.getAttribute('href') || '')) child.removeAttribute('href');
            } else {
              child.removeAttribute(attrs[i].name);
            }
          }
          if (child.tagName === 'A') {
            child.setAttribute('target', '_blank');
            child.setAttribute('rel', 'noopener noreferrer');
          }
        } else {                             // disallowed tag: unwrap to its children
          while (child.firstChild) node.insertBefore(child.firstChild, child);
          node.removeChild(child);
        }
      } else if (child.nodeType === 8) {     // comment
        node.removeChild(child);
      }
      child = next;
    }
  })(doc.body);
  return doc.body.innerHTML;
}

// To-text, not sanitize-for-HTML: strips tags, then decodes entities, so
// markup-shaped TEXT survives decoding (and the &amp; decode runs first, so
// even double-encoded input reaches a live '<'). The final replace therefore
// neutralizes every tag opener — '<' followed by an ASCII letter, '/', '!'
// or '?' — so no output of this function can open a tag in any sink. It is
// NOT attribute-context safe: '"' and '&' pass through, and esc() remains
// the rule at HTML sinks (tsanetgit/Zendesk_App#157).
function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<\/p>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/<(?=[A-Za-z\/!?])/g, '&lt;')
    .replace(/\n{3,}/g, '\n\n').trim();
}

})();
