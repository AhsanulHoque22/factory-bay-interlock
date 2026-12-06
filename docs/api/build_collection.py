"""Regenerates bay-interlock.postman_collection.json (Postman v2.1, also imports into Bruno/Insomnia)."""
import json

def req(name, method, path, body=None, desc="", tests=None, query=None):
    url = {"raw": "{{baseUrl}}" + path, "host": ["{{baseUrl}}"], "path": [p for p in path.strip("/").split("/")]}
    if query:
        url["query"] = [{"key": k, "value": v} for k, v in query.items()]
        url["raw"] += "?" + "&".join(f"{k}={v}" for k, v in query.items())
    r = {"method": method, "header": [], "url": url, "description": desc}
    if body is not None:
        r["header"].append({"key": "Content-Type", "value": "application/json"})
        r["body"] = {"mode": "raw", "raw": json.dumps(body, indent=2), "options": {"raw": {"language": "json"}}}
    item = {"name": name, "request": r}
    if tests:
        item["event"] = [{"listen": "test", "script": {"type": "text/javascript", "exec": tests}}]
    return item

def status(code, extra=None):
    t = [f'pm.test("status is {code}", () => pm.response.to.have.status({code}));']
    return t + (extra or [])

def ev(eid, typ, vid, vt, seq, direction=None, jid="{{junctionId}}"):
    b = {"event_id": eid, "event_type": typ, "vehicle_id": vid, "vehicle_type": vt,
         "sequence_no": seq, "timestamp": "2026-12-07T09:00:00Z", "junction_id": jid}
    if direction: b["direction"] = direction
    return b

J = "/api/junctions/{{junctionId}}"
folders = [
 ("0. Operations", [
   req("Health", "GET", "/api/health", desc="Liveness. Never needs a token.", tests=status(200)),
   req("Ready", "GET", "/api/ready", desc="Readiness. 503 while shutting down or when the DB is unreachable.", tests=status(200)),
   req("Metrics (Prometheus text)", "GET", "/api/metrics", desc="Needs a token when auth is on.", tests=status(200)),
 ]),
 ("1. Junctions", [
   req("Create junction", "POST", "/api/junctions", {"id": "{{junctionId}}", "name": "Junction A"},
       "Starts ALL_RED, AUTOMATIC. 409 JUNCTION_EXISTS if the id is taken (fine on re-runs). Role: admin.",
       ["pm.test('created or already exists', () => pm.expect([201,409]).to.include(pm.response.code));"]),
   req("Create junction B (no id: server assigns next letter)", "POST", "/api/junctions", {"name": "Junction B"}, "Role: admin."),
   req("Create junction: invalid id (expect 400)", "POST", "/api/junctions", {"id": "bad id!", "name": "x"}, tests=status(400)),
   req("Create scratch junction QA99", "POST", "/api/junctions", {"id": "QA99", "name": "Scratch QA99"}, "Role: admin. Used to show closing a junction.", ["pm.test('created or exists', () => pm.expect([201,409]).to.include(pm.response.code));"]),
   req("Close junction QA99", "DELETE", "/api/junctions/QA99", "Removes the junction, its queue and dedupe memory. The audit log keeps its history and gets a JUNCTION_CLOSED row. 404 if it does not exist. Role: admin.", status(200)),
   req("List junctions", "GET", "/api/junctions", tests=status(200)),
   req("Get junction", "GET", J, "Desired vs actual signals, queues, mode, scores, committed flag.", status(200)),
   req("Get unknown junction (expect 404)", "GET", "/api/junctions/NOPE", tests=status(404)),
 ]),
 ("2. Telemetry", [
   req("Vehicle arrives (EAST truck)", "POST", "/api/telemetry/events", ev("{{$guid}}", "VEHICLE_ARRIVED", "T1", "TRUCK", 1, "EAST"),
       "Role: operator. Returns ENQUEUED.", status(200, ['pm.test("ENQUEUED", () => pm.expect(pm.response.json().status).to.eql("ENQUEUED"));'])),
   req("Duplicate event_id (expect DUPLICATE_IGNORED)", "POST", "/api/telemetry/events", ev("dup-1", "VEHICLE_ARRIVED", "F9", "FORKLIFT", 1, "WEST"),
       "Send this twice: the second answer is DUPLICATE_IGNORED and the queue does not change.", status(200)),
   req("Stale sequence (expect STALE_OUT_OF_ORDER_IGNORED)", "POST", "/api/telemetry/events", ev("{{$guid}}", "VEHICLE_ARRIVED", "T1", "TRUCK", 0, "EAST"),
       "Sequence 0 for a vehicle already at sequence 1.", status(200, ['pm.test("stale", () => pm.expect(pm.response.json().status).to.eql("STALE_OUT_OF_ORDER_IGNORED"));'])),
   req("Emergency arrives (NORTH)", "POST", "/api/telemetry/events", ev("{{$guid}}", "VEHICLE_ARRIVED", "AMB1", "EMERGENCY", 1, "NORTH"),
       "Triggers a safe preemption: yellow, all-red, then green for NORTH/SOUTH.", status(200)),
   req("Vehicle cleared", "POST", "/api/telemetry/events", ev("{{$guid}}", "VEHICLE_CLEARED", "T1", "TRUCK", 2), "Direction is read from the stored record.", status(200)),
   req("Cleared before arrived (expect tombstone)", "POST", "/api/telemetry/events", ev("{{$guid}}", "VEHICLE_CLEARED", "GHOST", "TRUCK", 1),
       "Queues never go below 0.", status(200, ['pm.test("tombstoned", () => pm.expect(pm.response.json().status).to.eql("CLEARED_BEFORE_ARRIVED_TOMBSTONED"));'])),
   req("Malformed payload (expect 400)", "POST", "/api/telemetry/events", {"event_id": "x"}, tests=status(400)),
 ]),
 ("3. Operator commands", [
   req("Manual green request (NS)", "POST", J + "/commands", {"command": "MANUAL_GREEN_REQUEST", "phase": "NS", "operator_id": "op1", "ttl_seconds": 60},
       "202 accepted. 409 LEASE_HELD if another operator holds the lease, 409 EMERGENCY_ACTIVE during an emergency. With auth on, the operator identity is the token name and operator_id is ignored.",
       ["pm.test('accepted or policy rejection', () => pm.expect([202,409]).to.include(pm.response.code));"]),
   req("Return to automatic", "POST", J + "/commands", {"command": "RETURN_TO_AUTOMATIC"}, "Also clears a latched DEGRADED once the controller is healthy.",
       ["pm.test('accepted or controller fault', () => pm.expect([202,409]).to.include(pm.response.code));"]),
   req("Raw state write (expect 400 RAW_STATE_WRITE_REJECTED)", "POST", J + "/commands", {"command": "MANUAL_GREEN_REQUEST", "state": "NS_GREEN"},
       "Invariant 3: clients never write signal states.", status(400)),
 ]),
 ("4. Controller simulation", [
   req("Set controller AUTO_ACK", "PUT", J + "/controller", {"behavior": "AUTO_ACK", "delay_ms": 200}, "Role: simulator (disabled in production unless ENABLE_SIMULATOR_ENDPOINTS=true).", status(200)),
   req("Set controller ALWAYS_NACK", "PUT", J + "/controller", {"behavior": "ALWAYS_NACK"}, "The next lamp command is refused and the junction goes DEGRADED, all red."),
   req("Set controller OFFLINE", "PUT", J + "/controller", {"behavior": "OFFLINE"}),
   req("Set controller SLOW_ACK (4 s, longer than the 3 s watchdog)", "PUT", J + "/controller", {"behavior": "SLOW_ACK", "delay_ms": 4000}),
   req("Set controller MANUAL_ACK", "PUT", J + "/controller", {"behavior": "MANUAL_ACK"}, "Never auto-replies. Use the ack request below with the pendingCommand.commandId."),
   req("Simulate ACK", "POST", "/api/controller/ack", {"junction_id": "{{junctionId}}", "command_id": "{{commandId}}", "result": "ACK", "reported_state": "NS_YELLOW"},
       "Set the collection variable commandId from GET junction -> pendingCommand.commandId. Unknown or late ids are audited, never a 500.", status(200)),
   req("Simulate NACK", "POST", "/api/controller/ack", {"junction_id": "{{junctionId}}", "command_id": "{{commandId}}", "result": "NACK"}),
   req("Simulate OFFLINE", "POST", "/api/controller/ack", {"junction_id": "{{junctionId}}", "command_id": "{{commandId}}", "result": "OFFLINE"}),
   req("Simulate delayed ACK (2 s)", "POST", "/api/controller/ack", {"junction_id": "{{junctionId}}", "command_id": "{{commandId}}", "result": "ACK", "reported_state": "NS_YELLOW", "delay_ms": 2000},
       "Answers DELIVERY_SCHEDULED; the real result is audited when the reply is delivered."),
   req("Reset controller to AUTO_ACK", "PUT", J + "/controller", {"behavior": "AUTO_ACK", "delay_ms": 200}),
 ]),
 ("5. Audit history", [
   req("History (newest 20)", "GET", J + "/history", tests=status(200), query={"limit": "20"}),
   req("History filtered by event_type", "GET", J + "/history", query={"event_type": "VEHICLE_ARRIVED", "limit": "50"}, tests=status(200)),
   req("History filtered by direction", "GET", J + "/history", query={"direction": "EAST"}, tests=status(200)),
   req("History filtered by mode", "GET", J + "/history", query={"mode": "EMERGENCY"}, tests=status(200)),
   req("History next page", "GET", J + "/history", desc="Set before_id to nextBeforeId from the previous page.", query={"before_id": "{{beforeId}}", "limit": "20"}),
 ]),
 ("6. Concurrency stress (run the folder with the Collection Runner)", [
   req("Burst 1: truck arrives", "POST", "/api/telemetry/events", ev("burst-{{$guid}}", "VEHICLE_ARRIVED", "BT1", "TRUCK", 1, "EAST")),
   req("Burst 2: emergency arrives", "POST", "/api/telemetry/events", ev("burst-{{$guid}}", "VEHICLE_ARRIVED", "BE1", "EMERGENCY", 1, "NORTH")),
   req("Burst 3: manual override", "POST", J + "/commands", {"command": "MANUAL_GREEN_REQUEST", "phase": "EW", "operator_id": "op1"}),
   req("Burst 4: same event twice (a)", "POST", "/api/telemetry/events", ev("burst-dup", "VEHICLE_ARRIVED", "BF1", "FORKLIFT", 1, "WEST")),
   req("Burst 5: same event twice (b)", "POST", "/api/telemetry/events", ev("burst-dup", "VEHICLE_ARRIVED", "BF1", "FORKLIFT", 1, "WEST")),
   req("Check: never two greens", "GET", J, tests=status(200, [
     "const s = pm.response.json();",
     "const g = d => ['NORTH','SOUTH','EAST','WEST'].filter(x => d[x] === 'GREEN');",
     "['desiredSignals','actualSignals'].forEach(k => { const gr = g(s[k]); pm.test(k + ' has no conflicting greens', () => pm.expect(gr.every(x => ['NORTH','SOUTH'].includes(x)) || gr.every(x => ['EAST','WEST'].includes(x))).to.be.true); });",
     "pm.test('queues never negative', () => pm.expect(Object.values(s.queues).every(n => n >= 0)).to.be.true);"])),
 ]),
]

col = {
 "info": {"name": "Factory Floor Traffic & Bay Interlock API", "schema": "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
          "description": "Every endpoint with example bodies and expected status codes. Import into Postman, Bruno or Insomnia. Set the environment (baseUrl, junctionId, token). With auth disabled (dev mode) leave token empty."},
 "auth": {"type": "bearer", "bearer": [{"key": "token", "value": "{{token}}", "type": "string"}]},
 "item": [{"name": n, "item": items} for n, items in folders],
}
env = {"name": "Bay Interlock local", "values": [
  {"key": "baseUrl", "value": "http://localhost:3000", "enabled": True},
  {"key": "junctionId", "value": "A", "enabled": True},
  {"key": "token", "value": "", "enabled": True},
  {"key": "commandId", "value": "", "enabled": True},
  {"key": "beforeId", "value": "", "enabled": True}],
  "_postman_variable_scope": "environment"}
json.dump(col, open("docs/api/bay-interlock.postman_collection.json", "w"), indent=2)
json.dump(env, open("docs/api/bay-interlock.postman_environment.json", "w"), indent=2)
print(sum(len(i) for _, i in folders), "requests")
