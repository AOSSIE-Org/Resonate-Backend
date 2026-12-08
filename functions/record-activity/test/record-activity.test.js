import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import test from "node:test";

// Use the real node-appwrite package when installed; otherwise register a minimal
// ESM stub so unit tests run offline without requiring npm install.
const require = createRequire(import.meta.url);
try {
    require.resolve("node-appwrite");
} catch {
    registerHooks({
        resolve(specifier, context, nextResolve) {
            if (specifier === "node-appwrite") {
                return { url: "stub:node-appwrite", shortCircuit: true };
            }
            return nextResolve(specifier, context);
        },
        load(url, context, nextLoad) {
            if (url === "stub:node-appwrite") {
                return {
                    format: "module",
                    shortCircuit: true,
                    source: `
                        export class Client {
                            setEndpoint() { return this; }
                            setProject() { return this; }
                            setKey() { return this; }
                        }
                        export class TablesDB {
                            constructor(client) { this.client = client; }
                        }
                        export const Query = {
                            select: (cols) => ({ op: "select", cols }),
                            equal: (key, vals) => ({ op: "equal", key, vals }),
                            limit: (n) => ({ op: "limit", n }),
                        };
                    `,
                };
            }
            return nextLoad(url, context);
        },
    });
}

const { handleRecordActivity, parsePositiveIntEnv, parseRequestBody } = await import(
    "../src/main.js"
);
const { EMPTY_STATS, applyInteractions, toRowData } = await import("../src/stats.js");
const { applyInteractions: reconcileApplyInteractions } = await import(
    "../../reconcile-achievements/src/stats.js"
);

const BASE_ENV = {
    USER_DATA_DATABASE_ID: "main",
    USER_STATS_TABLE_ID: "user_stats",
    THRESHOLDS_TABLE_ID: "achievement_thresholds",
    ROOM_CREDITS_TABLE_ID: "room_credits",
    MASTER_DATABASE_ID: "main",
    ROOMS_TABLE_ID: "rooms",
    PARTICIPANTS_TABLE_ID: "participants",
    MIN_ROOM_PARTICIPANTS: "6",
    DAILY_INTERACTION_CAP: "100",
};

function withEnv(overrides, fn) {
    const previous = {};
    const merged = { ...BASE_ENV, ...overrides };
    for (const [k, v] of Object.entries(merged)) {
        previous[k] = process.env[k];
        if (v === undefined) {
            delete process.env[k];
        } else {
            process.env[k] = v;
        }
    }
    return Promise.resolve()
        .then(fn)
        .finally(() => {
            for (const [k, v] of Object.entries(previous)) {
                if (v === undefined) delete process.env[k];
                else process.env[k] = v;
            }
        });
}

function makeRes() {
    return {
        json(body, status = 200) {
            return { status, body };
        },
    };
}

function makeInMemoryTables({
    rooms = new Map(),
    participantsByRoom = new Map(),
    failNextStatsUpdate = false,
    failRollbackDelete = false,
} = {}) {
    const userStats = new Map();
    const roomCredits = new Map();
    const deletedCredits = [];
    let shouldFailNextUpdate = failNextStatsUpdate;

    const tables = {
        userStats,
        roomCredits,
        deletedCredits,
        async getRow({ tableId, rowId }) {
            if (tableId === "user_stats") {
                if (!userStats.has(rowId)) {
                    const err = new Error("Not found");
                    err.code = 404;
                    throw err;
                }
                return { $id: rowId, ...userStats.get(rowId) };
            }
            if (tableId === "rooms") {
                if (!rooms.has(rowId)) {
                    const err = new Error("Not found");
                    err.code = 404;
                    throw err;
                }
                return { $id: rowId, ...rooms.get(rowId) };
            }
            throw new Error(`Unexpected getRow table: ${tableId}`);
        },
        async createRow({ tableId, rowId, data }) {
            if (tableId === "user_stats") {
                if (userStats.has(rowId)) {
                    const err = new Error("Conflict");
                    err.code = 409;
                    throw err;
                }
                userStats.set(rowId, structuredClone(data));
                return { $id: rowId, ...userStats.get(rowId) };
            }
            if (tableId === "room_credits") {
                if (roomCredits.has(rowId)) {
                    const err = new Error("Conflict");
                    err.code = 409;
                    throw err;
                }
                roomCredits.set(rowId, structuredClone(data));
                return { $id: rowId, ...roomCredits.get(rowId) };
            }
            throw new Error(`Unexpected createRow table: ${tableId}`);
        },
        async updateRow({ tableId, rowId, data }) {
            if (tableId === "user_stats") {
                if (shouldFailNextUpdate) {
                    shouldFailNextUpdate = false;
                    throw new Error("Simulated transient Appwrite 500");
                }
                userStats.set(rowId, structuredClone(data));
                return { $id: rowId, ...userStats.get(rowId) };
            }
            throw new Error(`Unexpected updateRow table: ${tableId}`);
        },
        async deleteRow({ tableId, rowId }) {
            if (tableId === "room_credits") {
                if (failRollbackDelete) {
                    throw new Error("Simulated rollback delete failure");
                }
                deletedCredits.push(rowId);
                roomCredits.delete(rowId);
                return {};
            }
            throw new Error(`Unexpected deleteRow table: ${tableId}`);
        },
        async listRows({ tableId, queries = [] }) {
            if (tableId === "achievement_thresholds") {
                return { total: 0, rows: [] };
            }
            if (tableId === "participants") {
                const roomEq = queries.find((q) => q.op === "equal" && q.key === "roomId");
                const roomId = roomEq?.vals?.[0];
                const all = participantsByRoom.get(roomId) ?? [];
                const uidEq = queries.find((q) => q.op === "equal" && q.key === "uid");
                const modEq = queries.find((q) => q.op === "equal" && q.key === "isModerator");
                let filtered = all;
                if (uidEq) filtered = filtered.filter((p) => uidEq.vals.includes(p.uid));
                if (modEq) filtered = filtered.filter((p) => modEq.vals.includes(p.isModerator));
                return { total: filtered.length, rows: filtered.slice(0, 1) };
            }
            throw new Error(`Unexpected listRows table: ${tableId}`);
        },
    };
    return tables;
}

test("parsePositiveIntEnv falls back safely on empty, non-numeric, zero, or negative values", () => {
    assert.equal(parsePositiveIntEnv(undefined, 6), 6);
    assert.equal(parsePositiveIntEnv("", 6), 6);
    assert.equal(parsePositiveIntEnv("   ", 100), 100);
    assert.equal(parsePositiveIntEnv("abc", 100), 100);
    assert.equal(parsePositiveIntEnv("0", 6), 6);
    assert.equal(parsePositiveIntEnv("-4", 6), 6);
    assert.equal(parsePositiveIntEnv("3.5", 6), 6);
    assert.equal(parsePositiveIntEnv("12", 6), 12);
    assert.equal(parsePositiveIntEnv(" 50 ", 100), 50);
});

test("parseRequestBody accepts empty/plain objects and rejects null, arrays, primitives, and bad JSON", () => {
    assert.deepEqual(parseRequestBody(undefined), { ok: true, value: {} });
    assert.deepEqual(parseRequestBody(""), { ok: true, value: {} });
    assert.deepEqual(parseRequestBody("   "), { ok: true, value: {} });
    assert.deepEqual(parseRequestBody('{"action":"read"}'), {
        ok: true,
        value: { action: "read" },
    });
    assert.deepEqual(parseRequestBody({ action: "read" }), {
        ok: true,
        value: { action: "read" },
    });

    for (const invalid of ["null", "[]", "42", '"read"', "true", "{bad", [], 42, true]) {
        assert.deepEqual(
            parseRequestBody(invalid),
            { ok: false },
            `Should reject ${JSON.stringify(invalid)}`
        );
    }
});

test("applyInteractions guards against NaN/invalid dailyCap in both record-activity and reconcile-achievements", () => {
    for (const fn of [applyInteractions, reconcileApplyInteractions]) {
        for (const badCap of [NaN, Infinity, -5, 0, "", "abc", undefined, null]) {
            const next = fn(EMPTY_STATS, 5, badCap);
            assert.equal(next.interactions, 0, `Expected unchanged interactions for cap=${String(badCap)}`);
            assert.equal(next.dailyInteractions, 0, `Expected unchanged dailyInteractions for cap=${String(badCap)}`);
            assert.ok(Number.isFinite(next.interactions));
            assert.ok(Number.isFinite(next.dailyInteractions));
        }

        const ok = fn(EMPTY_STATS, 10, 100);
        assert.equal(ok.interactions, 10);
        assert.equal(ok.dailyInteractions, 10);
    }
});

test("non-object JSON request bodies return 400 instead of throwing uncaught TypeError", async () => {
    await withEnv({}, async () => {
        const tables = makeInMemoryTables();
        for (const rawBody of ["null", "[]", "123", '"activity"', "true"]) {
            const response = await handleRecordActivity({
                req: { headers: { "x-appwrite-user-id": "user-1" }, body: rawBody },
                res: makeRes(),
                log: () => {},
                error: () => {},
                tables,
            });
            assert.equal(response.status, 400, `Expected 400 for body=${rawBody}`);
            assert.equal(response.body.msg, "Malformed request body");
        }
    });
});

test("roomCredit rejects whitespace-only roomId with 400", async () => {
    await withEnv({}, async () => {
        const tables = makeInMemoryTables();
        const response = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "user-1" },
                body: JSON.stringify({ action: "roomCredit", roomId: "   " }),
            },
            res: makeRes(),
            log: () => {},
            error: () => {},
            tables,
        });
        assert.equal(response.status, 400);
        assert.equal(response.body.msg, "Missing roomId");
    });
});

test("roomCredit rolls back newly claimed room_credits row if user_stats update fails, allowing clean retry", async () => {
    await withEnv({}, async () => {
        const participants = Array.from({ length: 6 }, (_, i) => ({
            uid: `u-${i}`,
            isModerator: false,
        }));
        const tables = makeInMemoryTables({
            rooms: new Map([["room-42", { adminUid: "host-1" }]]),
            participantsByRoom: new Map([["room-42", participants]]),
            failNextStatsUpdate: true,
        });
        tables.userStats.set("host-1", toRowData(EMPTY_STATS));

        const errors = [];
        // First attempt: creditRoom inserts room_credits, then updateRow(user_stats) throws.
        const first = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "host-1" },
                body: JSON.stringify({ action: "roomCredit", roomId: "room-42" }),
            },
            res: makeRes(),
            log: () => {},
            error: (msg) => errors.push(msg),
            tables,
        });

        assert.equal(first.status, 500);
        assert.equal(tables.deletedCredits.length, 1, "Expected claimed room_credits row to be rolled back");
        assert.equal(tables.roomCredits.size, 0, "Rolled back credit must not remain in room_credits");
        assert.equal(tables.userStats.get("host-1").roomsHosted, 0);

        // Retry: must succeed and grant the credit rather than returning alreadyCredited.
        const retry = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "host-1" },
                body: JSON.stringify({ action: "roomCredit", roomId: "room-42" }),
            },
            res: makeRes(),
            log: () => {},
            error: () => {},
            tables,
        });

        assert.equal(retry.status, 200);
        assert.equal(retry.body.credited, true);
        assert.equal(retry.body.stats.roomsHosted, 1);
        assert.equal(tables.roomCredits.size, 1);

        // Subsequent duplicate call must still be rejected as alreadyCredited.
        const dup = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "host-1" },
                body: JSON.stringify({ action: "roomCredit", roomId: "room-42" }),
            },
            res: makeRes(),
            log: () => {},
            error: () => {},
            tables,
        });

        assert.equal(dup.status, 200);
        assert.equal(dup.body.credited, false);
        assert.equal(dup.body.reason, "alreadyCredited");
        assert.equal(dup.body.stats.roomsHosted, 1);
    });
});

test("rollback failure is logged and still returns clean 500 without unhandled rejection", async () => {
    await withEnv({}, async () => {
        const participants = Array.from({ length: 6 }, (_, i) => ({
            uid: `u-${i}`,
            isModerator: false,
        }));
        const tables = makeInMemoryTables({
            rooms: new Map([["room-99", { adminUid: "host-1" }]]),
            participantsByRoom: new Map([["room-99", participants]]),
            failNextStatsUpdate: true,
            failRollbackDelete: true,
        });
        tables.userStats.set("host-1", toRowData(EMPTY_STATS));

        const errors = [];
        const response = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "host-1" },
                body: JSON.stringify({ action: "roomCredit", roomId: "room-99" }),
            },
            res: makeRes(),
            log: () => {},
            error: (msg) => errors.push(msg),
            tables,
        });

        assert.equal(response.status, 500);
        assert.ok(errors.some((e) => e.includes("Failed to roll back room credit")));
    });
});

test("misconfigured MIN_ROOM_PARTICIPANTS and DAILY_INTERACTION_CAP fall back to safe defaults", async () => {
    await withEnv({ MIN_ROOM_PARTICIPANTS: "abc", DAILY_INTERACTION_CAP: "invalid" }, async () => {
        const tables = makeInMemoryTables({
            rooms: new Map([["small-room", { adminUid: "host-1" }]]),
            participantsByRoom: new Map([["small-room", [{ uid: "host-1", isModerator: false }]]]),
        });

        // 1-participant room must still be rejected as tooSmall (default 6), not credited.
        const creditRes = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "host-1" },
                body: JSON.stringify({ action: "roomCredit", roomId: "small-room" }),
            },
            res: makeRes(),
            log: () => {},
            error: () => {},
            tables,
        });
        assert.equal(creditRes.status, 200);
        assert.equal(creditRes.body.credited, false);
        assert.equal(creditRes.body.reason, "tooSmall");

        // Activity interactions must use default cap (100) and never produce NaN.
        const activityRes = await handleRecordActivity({
            req: {
                headers: { "x-appwrite-user-id": "host-1" },
                body: JSON.stringify({ action: "activity", interactions: 5 }),
            },
            res: makeRes(),
            log: () => {},
            error: () => {},
            tables,
        });
        assert.equal(activityRes.status, 200);
        assert.equal(activityRes.body.stats.interactions, 5);
        assert.equal(activityRes.body.stats.dailyInteractions, 5);
    });
});
