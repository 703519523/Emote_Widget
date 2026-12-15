const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const frontend = path.join(__dirname, "../emote_widget/web_frontend");
const driver = fs.readFileSync(path.join(frontend, "driver/emoteplayer.js"), "utf8");
const renderer = fs.readFileSync(path.join(frontend, "js/core_renderer.js"), "utf8");
const flush = () => new Promise(resolve => setImmediate(resolve));

function makeRuntime() {
    class Canvas {
        getContext() { return { clearRect() {} }; }
        getBoundingClientRect() { return { left: 0, top: 0 }; }
    }
    const canvas = new Canvas();
    const requests = new Map();
    const prepared = [];
    const loaded = [];
    const failed = [];
    let nextId = 0;
    const failures = new Set();
    const context = {
        HTMLCanvasElement: Canvas,
        document: { getElementById: () => canvas },
        console: { log() {}, error() {} },
        addEventListener() {},
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        scrollX: 0,
        scrollY: 0,
        EmotePlayer_Initialize: () => ++nextId,
        EmotePlayer_IsCharaProfileAvailable: () => false,
        EmotePlayer_CountMainTimelines: () => 0,
        EmotePlayer_Finish(id) {
            if (failures.has(id)) throw new Error("finish failed");
        },
        py_api: {
            on_model_load_prepared: id => prepared.push(id),
            on_model_load_succeeded: id => loaded.push(id),
            on_model_load_failed: (id, code) => failed.push([id, code]),
        },
    };
    for (const name of [
        "SetMeshDivisionRatio", "SetCoord", "SetScale", "SetRot", "SetVariable",
        "SetGrayscale", "SetColor", "SetWind",
    ]) context["EmotePlayer_" + name] = () => {};
    context.window = context;
    vm.createContext(context);
    vm.runInContext(driver, context);
    const Player = vm.runInContext("EmotePlayer", context);
    const Device = vm.runInContext("EmoteDevice", context);
    for (const method of ["initRenderCanvas", "initWebGL", "initGLEnv", "initRenderTexture", "initEmoteDevice"]) {
        Device.prototype[method] = () => true;
    }
    // Disable native drawing and physics. Registration and Player teardown
    // still run through the production implementations.
    Player.prototype.invalidatePhysics = () => {};
    Player.prototype.invalidateWind = () => {};
    Player.prototype.getBinaryAsync = url => new Promise(resolve => requests.set(url, resolve));
    vm.runInContext(renderer, context);
    const active = new Player(canvas);
    active.loadData(new Uint8Array());
    context.emotePlayer = active;
    return { context, Player, active, requests, prepared, loaded, failed, failures, initializations: () => nextId };
}

test("candidate stays detached until commit and other players keep rendering", async () => {
    const runtime = makeRuntime();
    const { context, Player, active, requests, prepared, loaded } = runtime;
    // Use another canvas so replacing the active Player must leave this one intact.
    const secondary = new Player(new context.HTMLCanvasElement());
    secondary.loadData(new Uint8Array());
    const pending = context.loadNewModel("next", "next-id");
    requests.get("next")(new Uint8Array());
    await flush();
    assert.deepEqual(prepared, ["next-id"]);
    assert.equal(context.emotePlayer, active);
    assert.deepEqual(new Set(Player.device.playerList), new Set([active, secondary]));

    context.commitModelLoad("next-id");
    await pending;
    assert.deepEqual(loaded, ["next-id"]);
    assert.notEqual(context.emotePlayer, active);
    assert.deepEqual(new Set(Player.device.playerList), new Set([context.emotePlayer, secondary]));
    Player.device.registerPlayer(secondary);
    Player.device.unregisterPlayer(active);
    assert.equal(Player.device.playerList.length, 2);
    assert.equal(Player.deviceRefCount, 2);
});

test("cancellation releases a pending candidate and ignores the late download", async () => {
    const { context, Player, active, requests, prepared, initializations } = makeRuntime();
    const pending = context.loadNewModel("late", "late-id");
    context.cancelModelLoad("late-id");
    assert.equal(Player.deviceRefCount, 1);
    requests.get("late")(new Uint8Array());
    await pending;
    assert.equal(initializations(), 1);
    assert.deepEqual(prepared, []);
    assert.deepEqual(Array.from(Player.device.playerList), [active]);
});

test("finish failure detaches the old player and releases its device reference", async () => {
    const { context, Player, active, requests, failures, loaded } = makeRuntime();
    failures.add(active.playerId);
    const pending = context.loadNewModel("replacement", "replacement-id");
    requests.get("replacement")(new Uint8Array());
    await flush();
    context.commitModelLoad("replacement-id");
    await pending;
    assert.deepEqual(loaded, ["replacement-id"]);
    assert.deepEqual(Array.from(Player.device.playerList), [context.emotePlayer]);
    assert.equal(active.initialized, false);
    active.destroy();
    assert.equal(Player.deviceRefCount, 1);
});

test("a candidate activation error restores the previous render registration", async () => {
    const { context, Player, active, requests, failed } = makeRuntime();
    Player.prototype.onRegister = function() {
        if (this !== active) throw new Error("activation failed");
    };
    const pending = context.loadNewModel("broken", "broken-id");
    requests.get("broken")(new Uint8Array());
    await flush();
    context.commitModelLoad("broken-id");
    await pending;

    assert.deepEqual(failed, [["broken-id", "MODEL_RUNTIME_LOAD_FAILED"]]);
    assert.equal(context.emotePlayer, active);
    assert.deepEqual(Array.from(Player.device.playerList), [active]);
    assert.equal(Player.deviceRefCount, 1);
});
