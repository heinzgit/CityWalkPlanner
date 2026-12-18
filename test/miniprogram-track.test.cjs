const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadTrackUtils() {
  const filename = path.resolve(__dirname, "../miniprogram/utils/track.js");
  const source = fs.readFileSync(filename, "utf8");
  const sandbox = { module: { exports: {} } };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(source, sandbox, { filename });
  return sandbox.module.exports;
}

function loadRouteCompletionUtils() {
  const filename = path.resolve(__dirname, "../miniprogram/utils/routeCompletion.js");
  const source = fs.readFileSync(filename, "utf8");
  const sandbox = { module: { exports: {} } };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(source, sandbox, { filename });
  return sandbox.module.exports;
}

function loadApiService(wxMock) {
  const filename = path.resolve(__dirname, "../miniprogram/services/api.js");
  const source = fs.readFileSync(filename, "utf8");
  const sandbox = {
    Promise,
    Set,
    console,
    module: { exports: {} },
    wx: wxMock
  };
  sandbox.exports = sandbox.module.exports;
  vm.runInNewContext(source, sandbox, { filename });
  return sandbox.module.exports;
}

const {
  distanceMeters,
  normalizeSamplingIntervalSeconds,
  shouldAppendTrackPoint,
  simplifyTrackPoints
} = loadTrackUtils();
const {
  WALKING_ROUTE_COLOR,
  VEHICLE_ROUTE_COLOR,
  completionDateFromRouteName,
  routeDistanceMeters,
  travelModeFromRouteColor
} = loadRouteCompletionUtils();
const metersToLatitude = (meters) => meters / 111320;

function loadMapPage(apiMock = {}) {
  const filename = path.resolve(__dirname, "../miniprogram/pages/map/index.js");
  const source = fs.readFileSync(filename, "utf8");
  let definition;
  const sandbox = {
    Page: (pageDefinition) => {
      definition = pageDefinition;
    },
    clearTimeout,
    console,
    setTimeout,
    wx: {},
    require: (request) => {
      if (request === "../../utils/track") return loadTrackUtils();
      if (request === "../../utils/routeCompletion") return loadRouteCompletionUtils();
      if (request === "../../utils/coord") {
        return {
          bd09ToGcj02: (value) => value,
          gcj02ToBd09: (value) => value,
          toMapPoint: (value) => ({ longitude: value.lng, latitude: value.lat })
        };
      }
      if (request === "../../services/api") {
        return {
          api: apiMock,
          getServerIp: () => "192.168.0.102",
          isValidServerIp: (value) => {
            const parts = String(value || "").trim().split(".");
            return (
              parts.length === 4 &&
              parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) >= 0 && Number(part) <= 255)
            );
          },
          setServerIp: (value) => value
        };
      }
      if (request === "../../services/localWalks") return {};
      if (request === "../../services/serverRouteCache") return { clearServerRouteCache: () => {} };
      throw new Error(`Unexpected module: ${request}`);
    }
  };
  vm.runInNewContext(source, sandbox, { filename });
  return definition;
}

function createMapPage(apiMock = {}) {
  const definition = loadMapPage(apiMock);
  const updates = [];
  return {
    page: {
      ...definition,
      data: { ...definition.data },
      setData(update, callback) {
        updates.push(update);
        callback?.();
      }
    },
    updates
  };
}

function point(northMeters, overrides = {}) {
  return {
    lng: 121.4737,
    lat: 31.2304 + metersToLatitude(northMeters),
    accuracy: 10,
    speed: 1.2,
    capturedAt: new Date(1700000000000 + northMeters * 1000).toISOString(),
    ...overrides
  };
}

test("distanceMeters returns walking-scale distances", () => {
  assert.ok(Math.abs(distanceMeters(point(0), point(100)) - 100) < 1);
});

test("track filter rejects invalid and low-quality first points", () => {
  assert.equal(shouldAppendTrackPoint([], point(0, { lng: NaN })), false);
  assert.equal(shouldAppendTrackPoint([], point(0, { accuracy: 81 })), false);
  assert.equal(shouldAppendTrackPoint([], point(0)), true);
});

test("track filter enforces the minimum time interval", () => {
  const previous = point(0);
  const tooSoon = point(20, { capturedAt: new Date(1700000019999).toISOString() });
  const afterInterval = point(20, { capturedAt: new Date(1700000020000).toISOString() });

  assert.equal(shouldAppendTrackPoint([previous], tooSoon), false);
  assert.equal(shouldAppendTrackPoint([previous], afterInterval), true);
});

test("sampling interval input is rounded and constrained to the supported range", () => {
  assert.equal(normalizeSamplingIntervalSeconds(""), 20);
  assert.equal(normalizeSamplingIntervalSeconds("5.6"), 6);
  assert.equal(normalizeSamplingIntervalSeconds(0), 1);
  assert.equal(normalizeSamplingIntervalSeconds(500), 300);
  assert.equal(normalizeSamplingIntervalSeconds("not-a-number"), 20);
});

test("server IP setting is validated and retained without clearing the login token", async () => {
  const storage = new Map([
    ["citywalk_session_token", "existing-login-token"]
  ]);
  const requests = [];
  const wxMock = {
    getStorageSync(key) {
      return storage.get(key);
    },
    setStorageSync(key, value) {
      storage.set(key, value);
    },
    removeStorageSync(key) {
      storage.delete(key);
    },
    request(options) {
      requests.push(options);
      options.success({ statusCode: 200, data: { folders: [], routes: [] } });
    }
  };
  const { api, getServerIp, getToken, isValidServerIp, setServerIp } = loadApiService(wxMock);

  assert.equal(isValidServerIp("192.168.1.20"), true);
  assert.equal(isValidServerIp("256.168.1.20"), false);
  assert.equal(isValidServerIp("192.168.1"), false);
  assert.equal(isValidServerIp("http://192.168.1.20"), false);

  setServerIp("10.0.0.8");
  assert.equal(getServerIp(), "10.0.0.8");
  assert.equal(getToken(), "existing-login-token");
  assert.equal(storage.get("citywalk_session_token"), "existing-login-token");

  await api.getTree();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://10.0.0.8:43101/api/tree");
  assert.equal(requests[0].header.Authorization, "Bearer existing-login-token");
});

test("route completion derives mode, date, and distance for local walks", () => {
  assert.equal(travelModeFromRouteColor(WALKING_ROUTE_COLOR), "walking");
  assert.equal(travelModeFromRouteColor(VEHICLE_ROUTE_COLOR), "vehicle");
  assert.equal(travelModeFromRouteColor("#unknown"), "walking");
  assert.equal(completionDateFromRouteName("2026/11/17 08:30-09:20", "2026-01-01"), "2026-11-17");
  assert.equal(completionDateFromRouteName("11-17 08:30", "2026-01-01"), "2026-11-17");
  assert.equal(completionDateFromRouteName("没有日期", "2026-01-01"), "2026-01-01");

  const route = [point(0), point(100)];
  assert.ok(Math.abs(routeDistanceMeters(route) - 100) <= 2);
});

test("track filter accepts a manually configured minimum interval", () => {
  const previous = point(0);
  const afterSixSeconds = point(20, { capturedAt: new Date(1700000006000).toISOString() });

  assert.equal(shouldAppendTrackPoint([previous], afterSixSeconds), false);
  assert.equal(shouldAppendTrackPoint([previous], afterSixSeconds, { minIntervalMs: 5000 }), true);
});

test("track filter suppresses stationary drift while retaining walking movement", () => {
  const previous = point(0);
  const capturedAt = new Date(1700000020000).toISOString();

  assert.equal(shouldAppendTrackPoint([previous], point(6, { speed: 0.1, capturedAt })), false);
  assert.equal(shouldAppendTrackPoint([previous], point(6, { speed: 1.2, capturedAt })), true);
});

test("track filter adapts the distance threshold to reported accuracy", () => {
  const previous = point(0, { accuracy: 60 });
  const capturedAt = new Date(1700000020000).toISOString();

  assert.equal(shouldAppendTrackPoint([previous], point(7, { accuracy: 60, capturedAt })), false);
  assert.equal(shouldAppendTrackPoint([previous], point(10, { accuracy: 60, capturedAt })), true);
});

test("preview simplification keeps endpoints and meaningful turns", () => {
  const northbound = Array.from({ length: 301 }, (_value, index) => point(index));
  const corner = northbound[northbound.length - 1];
  const eastbound = Array.from({ length: 300 }, (_value, index) => ({
    ...point(300 + index + 1),
    lng: corner.lng + (index + 1) / (111320 * Math.cos((corner.lat * Math.PI) / 180)),
    lat: corner.lat
  }));
  const route = [...northbound, ...eastbound];
  const simplified = simplifyTrackPoints(route, { toleranceMeters: 3, maxPoints: 20 });

  assert.equal(simplified[0], route[0]);
  assert.equal(simplified[simplified.length - 1], route[route.length - 1]);
  assert.ok(simplified.includes(corner));
  assert.ok(simplified.length <= 20);
});

test("preview simplification always respects its hard point limit", () => {
  const route = Array.from({ length: 1000 }, (_value, index) => ({
    ...point(index * 2),
    lng: 121.4737 + (index % 2 === 0 ? 0 : 0.001)
  }));
  const simplified = simplifyTrackPoints(route, { toleranceMeters: 1, maxPoints: 50 });

  assert.ok(simplified.length <= 50);
  assert.equal(simplified[0], route[0]);
  assert.equal(simplified[simplified.length - 1], route[route.length - 1]);
});

test("background location events only update the in-memory buffers", () => {
  const { page, updates } = createMapPage();
  const previous = point(0, { capturedAt: new Date(Date.now() - 21000).toISOString() });
  page.trackPoints = [previous];
  page.previewTrackPoints = [previous];
  page.trackRenderTimer = null;
  page.isPageVisible = false;

  page.handleLocationChange({
    longitude: point(10).lng,
    latitude: point(10).lat,
    accuracy: 10,
    speed: 1.2
  });

  assert.equal(page.trackPoints.length, 2);
  assert.equal(page.previewTrackPoints.length, 2);
  assert.equal(updates.length, 0);
});

test("map recording applies the interval selected for the current walk", () => {
  const { page } = createMapPage();
  const previous = point(0, { capturedAt: new Date(Date.now() - 6000).toISOString() });
  page.trackPoints = [previous];
  page.previewTrackPoints = [previous];
  page.recordingSamplingIntervalMs = 5000;
  page.trackRenderTimer = null;
  page.isPageVisible = false;

  page.handleLocationChange({
    longitude: point(10).lng,
    latitude: point(10).lat,
    accuracy: 10,
    speed: 1.2
  });

  assert.equal(page.trackPoints.length, 2);
});

test("local display routes preserve the walk color and fall back for legacy drafts", () => {
  const { page } = createMapPage();
  const displayRoutes = page.buildDisplayRoutes([], [
    { id: "walk", name: "走路", points: [], color: WALKING_ROUTE_COLOR, travelMode: "walking" },
    { id: "legacy", name: "旧路线", points: [] }
  ]);

  assert.equal(displayRoutes[0].color, WALKING_ROUTE_COLOR);
  assert.equal(displayRoutes[0].travelMode, "walking");
  assert.equal(displayRoutes[1].color, WALKING_ROUTE_COLOR);
  assert.equal(displayRoutes[1].travelMode, "walking");
});

test("local-only mode hides server routes and empty server folders", () => {
  const { page } = createMapPage();
  page.data.showLocalRoutesOnly = true;
  const displayRoutes = page.buildDisplayRoutes(
    [{ id: "server-route", name: "服务器路线", points: [{ lng: 1, lat: 1 }, { lng: 2, lat: 2 }], isVisible: true }],
    [{ id: "local-route", name: "本地路线", points: [{ lng: 1, lat: 1 }, { lng: 2, lat: 2 }] }]
  );

  assert.equal(displayRoutes.length, 1);
  assert.equal(displayRoutes[0].id, "local-route");
  const tree = page.buildRouteTree(
    [{ id: "empty-folder", name: "空目录", parentId: null, sortOrder: 0 }],
    displayRoutes
  );
  assert.equal(tree.some((node) => node.id === "empty-folder"), false);
  assert.equal(tree.some((node) => node.id === "__local_walks__"), true);
});

test("local sync patches completion fields when an older create endpoint ignores them", async () => {
  const requests = [];
  const apiMock = {
    createRouteFromWalk(payload) {
      requests.push({ method: "create", payload });
      return Promise.resolve({ id: "route-1", completedOn: null, distanceMeters: null, travelMode: null });
    },
    updateRoute(id, payload) {
      requests.push({ method: "update", id, payload });
      return Promise.resolve({ id, ...payload });
    }
  };
  const { page } = createMapPage(apiMock);

  const route = await page.uploadLocalWalk({
    name: "2026/11/17 08:30-09:20",
    description: null,
    color: VEHICLE_ROUTE_COLOR,
    travelMode: "vehicle",
    points: [point(0), point(100)]
  });

  assert.equal(requests.length, 2);
  assert.equal(requests[0].payload.completedOn, "2026-11-17");
  assert.equal(requests[0].payload.travelMode, "vehicle");
  assert.equal(requests[1].method, "update");
  assert.equal(requests[1].id, "route-1");
  assert.equal(requests[1].payload.completedOn, "2026-11-17");
  assert.equal(requests[1].payload.travelMode, "vehicle");
  assert.equal(route.completedOn, "2026-11-17");
});

test("foreground preview updates only the live polyline after initialization", () => {
  const { page, updates } = createMapPage();
  const baseLine = { points: [{ longitude: 1, latitude: 1 }], color: "#000000" };
  page.isPageVisible = true;
  page.routePolylines = [baseLine];
  page.previewTrackPoints = [point(0), point(10)];
  page.data.polylines = [baseLine, { points: [] }];

  page.renderTrackPreview();

  assert.deepEqual(Object.keys(updates[0]), ["polylines[1].points"]);
  assert.equal(updates[0]["polylines[1].points"].length, 2);
});

test("tapping a route selects it and renders its direction and start marker", () => {
  const { page, updates } = createMapPage();
  page.isPageVisible = true;
  page.previewTrackPoints = [];
  page.data.displayRoutes = [
    {
      id: "route-1",
      name: "河边散步",
      sourceType: "local",
      pointSystem: "gcj02",
      color: WALKING_ROUTE_COLOR,
      points: [point(0), point(100)]
    }
  ];

  const tapOffsetLongitude = 100 / (111320 * Math.cos((point(40).lat * Math.PI) / 180));
  page.handleMapTap({ detail: { longitude: 121.4737 + tapOffsetLongitude, latitude: point(40).lat } });

  assert.equal(updates[0].selectedRouteId, "route-1");
  assert.equal(updates[0].selectedRouteName, "河边散步");
  assert.equal(updates[0].selectedRouteDistance, "100 米");

  page.data.selectedRouteId = "route-1";
  page.renderPolylines();
  const renderedState = updates.find((update) => update.markers?.length);
  assert.equal(renderedState.markers.length, 2);
  assert.equal(renderedState.markers[0].title, "起点");
  assert.equal(renderedState.markers[0].iconPath, "/images/route-start.png");
  assert.equal(renderedState.markers[0].label.bgColor, "#e05a47");
  assert.equal(renderedState.markers[1].title, "终点");
  assert.equal(renderedState.markers[1].iconPath, "/images/route-start.png");
  assert.equal(renderedState.markers[1].label.bgColor, "#e05a47");
  const routeLineState = updates[updates.length - 1];
  assert.equal(routeLineState.polylines[0].arrowLine, true);
});

test("selected route is painted above other routes", () => {
  const { page } = createMapPage();
  page.data.selectedRouteId = "selected";
  page.data.displayRoutes = [
    { id: "selected", color: "#19a974", points: [point(0), point(100)] },
    { id: "other", color: "#2f54eb", points: [point(0), point(100)] }
  ];

  page.renderPolylines();

  assert.equal(page.routePolylines.length, 2);
  assert.equal(page.routePolylines[1].color, "#19a974");
  assert.equal(page.routePolylines[1].width, 7);
  assert.equal(page.routePolylines[1].arrowLine, true);
});

test("route tree initially expands only first-level folders", () => {
  const { page } = createMapPage();
  const routeTree = page.buildRouteTree(
    [
      { id: "root", name: "一级目录", parentId: null, sortOrder: 0 },
      { id: "child", name: "二级目录", parentId: "root", sortOrder: 0 }
    ],
    []
  );

  assert.deepEqual(Array.from(page.mergeExpandedFolderIds(routeTree)), ["root"]);
});

test("server refresh after local sync resets expansion to first-level folders", () => {
  const { page, updates } = createMapPage();
  page.data.expandedFolderIds = ["root", "child"];

  page.applyServerRoutes(
    {
      folders: [
        { id: "root", name: "一级目录", parentId: null, sortOrder: 0 },
        { id: "child", name: "二级目录", parentId: "root", sortOrder: 0 }
      ],
      routes: []
    },
    { preserveSelectedId: true, expandRootFoldersOnly: true }
  );

  assert.deepEqual(Array.from(updates[0].expandedFolderIds), ["root"]);
});
