import { disposeTrackerFixture, trackerFixture as fixture } from "../support/tracker-fixture.js";
import { expect, test } from "bun:test";
import { buildReportModels } from "../../src/reporting/build.js";
import { generateReport } from "../../src/reporting/artifacts.js";
import { renderReportDetailHtml } from "../../src/reporting/html.js";
import { renderReport } from "../../src/reporting/markdown.js";
import { TrackerStore } from "../../src/tracking/store.js";
import type { ReportSnapshot } from "../../src/tracking/models.js";

function emptySnapshot(): ReportSnapshot {
  return {
    sessions: [],
    actions: [],
    slices: [],
    beads: [],
    associations: [],
    closeouts: [],
    sourceHighWaterMark: 0,
  };
}

function end(
  store: TrackerStore,
  sessionID: string,
  actionID: string,
  endedAt: number,
  sequence: number,
): void {
  store.endAction({
    eventID: `${actionID}-end`,
    aggregateID: sessionID,
    sequence,
    sessionID,
    actionID,
    outcome: "completed",
    endedAt,
  });
}

test("renders a published child as not started without child scoping", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "epic-1", type: "epic", validatedAt: 1 });
    store.recordTopology({
      beadID: "child-1",
      type: "task",
      parentBeadID: "epic-1",
      validatedAt: 1,
    });

    const child = generateReport(store, { bead: "child-1" }, 100).report;
    expect(child.kind).toBe("child");
    expect(child.lifecycleState).toBe("Not started");
    expect(child.phaseTotals.scoping.activeMs).toBe(0);
    expect(child.phaseTotals["scoping-decomposition"].activeMs).toBe(0);
    expect(child.metrics.activeMs).toBe(0);
    expect(child.actions).toEqual([]);
    expect(child.sessions).toEqual([]);

    const epic = generateReport(store, { bead: "epic-1" }, 100).report;
    expect(epic.initiativeState).toBe("not-started");
    expect(epic.elapsed).toEqual({ startAt: null, endAt: null, durationMs: 0, open: false });
    expect(epic.children?.[0]).toMatchObject({
      beadID: "child-1",
      lifecycleState: "Not started",
      metrics: { activeMs: 0 },
    });
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("renders incomplete action ends as unknown rather than open", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "bead-1", type: "task", validatedAt: 1 });
    store.recordSession({ sessionID: "session-1", observedAt: 1 });
    store.recordAssociation({
      receiptID: "association-1",
      sessionID: "session-1",
      beadID: "bead-1",
      source: "selection",
      observedAt: 1,
    });
    store.startAction({
      sessionID: "session-1",
      actionID: "stale",
      observedRole: "worker",
      startedAt: 10,
      receiptID: "stale-start",
    });
    store.recoverStaleActions([{ sessionID: "session-1", actionID: "stale" }], {
      eventID: "session-deleted",
      aggregateID: "session-1",
      sequence: 1,
      eventType: "session.deleted",
      observedAt: 20,
    });

    const view = renderReport(generateReport(store, { bead: "bead-1" }, 30).report);
    expect(view).toContain("| 10 | unknown | session-1 | stale |");
    expect(view).not.toContain("| 10 | open | session-1 | stale |");
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("keeps epic output to direct metrics and child summaries", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "epic-1", type: "epic", validatedAt: 1 });
    store.recordTopology({
      beadID: "child-1",
      type: "task",
      parentBeadID: "epic-1",
      validatedAt: 1,
    });
    store.recordSession({ sessionID: "epic-session", observedAt: 1 });
    store.recordAssociation({
      receiptID: "epic-association",
      sessionID: "epic-session",
      beadID: "epic-1",
      source: "selection",
      observedAt: 1,
    });
    store.startAction({
      sessionID: "epic-session",
      actionID: "direct",
      observedRole: "orchestrator",
      startedAt: 10,
    });
    end(store, "epic-session", "direct", 110, 1);
    store.recordSession({ sessionID: "child-session", observedAt: 1 });
    store.recordAssociation({
      receiptID: "child-association",
      sessionID: "child-session",
      beadID: "child-1",
      source: "selection",
      observedAt: 1,
    });
    store.startAction({
      sessionID: "child-session",
      actionID: "child-work",
      observedRole: "worker",
      startedAt: 20,
    });
    end(store, "child-session", "child-work", 220, 1);

    const report = generateReport(store, { bead: "epic-1" }, 300).report;
    expect(report.metrics).toMatchObject({
      activeMs: 100,
      directActiveMs: 100,
      summedChildActiveMs: 200,
      combinedActiveMs: 300,
    });
    expect(report.phaseTotals.coordination.activeMs).toBe(100);
    expect(report.phaseTotals.implementation.activeMs).toBe(0);
    expect(report.elapsed.durationMs).toBe(290);
    expect(report.metrics.combinedActiveMs! > report.elapsed.durationMs).toBe(true);
    expect(report.children?.[0].metrics.activeMs).toBe(200);
    expect(report.actions).toBeUndefined();
    expect(report.sessions).toBeUndefined();
    expect(JSON.stringify(report.children)).not.toContain("child-session");
    expect(JSON.stringify(report.children)).not.toContain("child-work");
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("classifies same-root creation history as standalone scoping without inference", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "standalone-1", type: "feature", validatedAt: 1 });
    store.recordSession({ sessionID: "root-1", observedAt: 10 });
    store.startAction({
      sessionID: "root-1",
      actionID: "before-create",
      observedRole: "worker",
      startedAt: 10,
    });
    end(store, "root-1", "before-create", 20, 1);
    store.startAction({
      sessionID: "root-1",
      actionID: "create",
      observedRole: "orchestrator",
      startedAt: 30,
    });
    store.recordAssociation({
      receiptID: "creation-1",
      sessionID: "root-1",
      beadID: "standalone-1",
      source: "creation",
      observedAt: 40,
    });
    end(store, "root-1", "create", 50, 2);
    store.startAction({
      sessionID: "root-1",
      actionID: "after-create",
      observedRole: "worker",
      startedAt: 60,
    });
    end(store, "root-1", "after-create", 80, 3);

    const report = generateReport(store, { bead: "standalone-1" }, 90).report;
    expect(report.kind).toBe("standalone");
    expect(report.phaseTotals.scoping.activeMs).toBe(20);
    expect(report.phaseTotals.coordination.activeMs).toBe(10);
    expect(report.phaseTotals.implementation.activeMs).toBe(20);
    expect(report.metrics.activeMs).toBe(50);
    expect(report.warnings).toEqual([]);
    const view = renderReport(report);
    expect(view).toContain("# Standalone detailed report");
    expect(view).toContain("| Scoping | 20 ms | 2 |");
    expect(view).toContain("| Coordination | 10 ms | 1 |");
    expect(view.indexOf("| Scoping |") < view.indexOf("| Implementation |")).toBe(true);
    expect(view).toContain("## Shared-clock lane timeline");

    const detail = buildReportModels(
      store.readReportSnapshot(),
      { bead: "standalone-1" },
      90,
    ).reportDetail;
    expect(detail.passes.map(({ phaseKey, activeMs }) => [phaseKey, activeMs])).toEqual([
      ["scoping", 10],
      ["scoping", 10],
      ["coordination", 10],
      ["implementation", 20],
    ]);
    const html = renderReportDetailHtml(detail);
    expect(html).toContain("Scoping");
    expect(html).toContain("Coordination");
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("classifies pre-creation architect and internal-gate roles without inferring unknown activity", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "role-bead", type: "task", validatedAt: 1 });
    store.recordSession({ sessionID: "role-root", observedAt: 1 });
    const roles = [
      "architect",
      "plan",
      "planner",
      "orchestrator",
      "worker",
      "reviewer",
      "test-scope-reviewer",
      "scope-complexity-reviewer",
      "integration",
      "build",
      "investigator",
    ] as const;
    roles.forEach((role, index) => {
      const actionID = `role-${role}`;
      store.startAction({
        sessionID: "role-root",
        actionID,
        observedRole: role,
        startedAt: index * 10,
      });
      end(store, "role-root", actionID, index * 10 + 5, index + 1);
    });
    store.recordSession({ sessionID: "unassigned-root", observedAt: 100 });
    store.startAction({
      sessionID: "unassigned-root",
      actionID: "unassigned",
      observedRole: "worker",
      startedAt: 100,
    });
    end(store, "unassigned-root", "unassigned", 110, 1);
    store.recordAssociation({
      receiptID: "role-creation",
      sessionID: "role-root",
      beadID: "role-bead",
      source: "creation",
      observedAt: 90,
    });

    const report = generateReport(store, { bead: "role-bead" }, 120).report;
    expect(report.phaseTotals.scoping).toEqual({ activeMs: 20, actionCount: 4 });
    expect(report.phaseTotals["scoping-decomposition"]).toEqual({ activeMs: 10, actionCount: 2 });
    expect(report.phaseTotals["internal-gate"]).toEqual({ activeMs: 10, actionCount: 2 });
    expect(report.phaseTotals.unclassified).toEqual({ activeMs: 5, actionCount: 1 });
    expect(report.phaseTotals.implementation).toEqual({ activeMs: 0, actionCount: 0 });
    expect(renderReport(report)).toContain("| Scoping and decomposition | 10 ms | 2 |");
    const allActivity = generateReport(store, {}, 120).report;
    expect(allActivity.phaseTotals.unclassified).toEqual({ activeMs: 20, actionCount: 3 });
    const detail = buildReportModels(
      store.readReportSnapshot(),
      { bead: "role-bead" },
      120,
    ).reportDetail;
    expect(
      detail.passes.some(
        ({ agent, phaseKey }) => agent === "unknown" && phaseKey === "unclassified",
      ),
    ).toBe(true);
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("applies the creation boundary before epic post-creation role rules", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "epic-boundary", type: "epic", validatedAt: 1 });
    store.recordSession({ sessionID: "epic-root", observedAt: 1 });
    store.startAction({
      sessionID: "epic-root",
      actionID: "pre-coordinate",
      observedRole: "orchestrator",
      startedAt: 10,
    });
    end(store, "epic-root", "pre-coordinate", 20, 1);
    store.startAction({
      sessionID: "epic-root",
      actionID: "pre-decompose",
      observedRole: "architect",
      startedAt: 20,
    });
    end(store, "epic-root", "pre-decompose", 30, 2);
    store.recordAssociation({
      receiptID: "epic-boundary-receipt",
      sessionID: "epic-root",
      beadID: "epic-boundary",
      source: "creation",
      observedAt: 40,
    });
    store.startAction({
      sessionID: "epic-root",
      actionID: "post-coordinate",
      observedRole: "orchestrator",
      startedAt: 50,
    });
    end(store, "epic-root", "post-coordinate", 60, 3);
    store.startAction({
      sessionID: "epic-root",
      actionID: "post-decompose",
      observedRole: "architect",
      startedAt: 60,
    });
    end(store, "epic-root", "post-decompose", 70, 4);

    const phases = generateReport(store, { bead: "epic-boundary" }, 80).report.phaseTotals;
    expect(phases.scoping).toEqual({ activeMs: 10, actionCount: 1 });
    expect(phases["scoping-decomposition"]).toEqual({ activeMs: 20, actionCount: 2 });
    expect(phases.coordination).toEqual({ activeMs: 10, actionCount: 1 });
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("classifies architect-launched proposal review before the creation boundary", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "proposal-epic", type: "epic", validatedAt: 1 });
    store.recordSession({ sessionID: "architect-parent", observedAt: 1 });
    store.startAction({
      sessionID: "architect-parent",
      actionID: "architect-work",
      observedRole: "architect",
      startedAt: 10,
    });
    end(store, "architect-parent", "architect-work", 20, 1);
    store.recordAssociation({
      receiptID: "proposal-creation",
      sessionID: "architect-parent",
      beadID: "proposal-epic",
      source: "creation",
      observedAt: 40,
    });
    store.recordSession({
      sessionID: "proposal-reviewer",
      parentSessionID: "architect-parent",
      observedAt: 15,
    });
    store.recordAssociation({
      receiptID: "proposal-review-lane",
      sessionID: "proposal-reviewer",
      beadID: "proposal-epic",
      source: "inherited-lane",
      sourceReceiptID: "proposal-creation",
      observedAt: 15,
    });
    store.startAction({
      sessionID: "proposal-reviewer",
      actionID: "proposal-review",
      observedRole: "reviewer",
      startedAt: 15,
    });
    end(store, "proposal-reviewer", "proposal-review", 25, 1);

    const phases = generateReport(store, { bead: "proposal-epic" }, 50).report.phaseTotals;
    expect(phases["scoping-decomposition"]).toEqual({ activeMs: 20, actionCount: 2 });
    expect(phases.scoping).toEqual({ activeMs: 0, actionCount: 0 });
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("renders scoping and decomposition in standalone and child phase summaries", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "scope-epic", type: "epic", validatedAt: 1 });
    store.recordTopology({ beadID: "scope-standalone", type: "feature", validatedAt: 1 });
    store.recordTopology({
      beadID: "scope-child",
      type: "task",
      parentBeadID: "scope-epic",
      validatedAt: 1,
    });
    for (const [sessionID, beadID] of [
      ["standalone-architect", "scope-standalone"],
      ["child-architect", "scope-child"],
    ]) {
      store.recordSession({ sessionID, observedAt: 1 });
      store.recordAssociation({
        receiptID: `${sessionID}-association`,
        sessionID,
        beadID,
        source: "selection",
        observedAt: 1,
      });
      store.startAction({
        sessionID,
        actionID: `architecture-${sessionID}`,
        observedRole: "architect",
        startedAt: 10,
      });
      end(store, sessionID, `architecture-${sessionID}`, 20, 1);
    }

    expect(renderReport(generateReport(store, { bead: "scope-standalone" }, 30).report)).toContain(
      "| Scoping and decomposition | 10 ms | 1 |",
    );
    expect(renderReport(generateReport(store, { bead: "scope-child" }, 30).report)).toContain(
      "| Scoping and decomposition | 10 ms | 1 |",
    );
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("keeps gate phase separate from parent-role totals and classifies architect proposal review", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "standalone", type: "feature", validatedAt: 1 });
    store.recordTopology({ beadID: "epic", type: "epic", validatedAt: 1 });
    store.recordTopology({
      beadID: "child",
      type: "task",
      parentBeadID: "epic",
      validatedAt: 1,
    });
    const sessions = [
      ["worker", undefined, "worker"],
      ["test-gate", "worker", "test-scope-reviewer"],
      ["reviewer", undefined, "reviewer"],
      ["architect", undefined, "architect"],
      ["proposal-review", "architect", "reviewer"],
      ["epic-architect", undefined, "architect"],
      ["epic-reviewer", undefined, "architect"],
      ["epic-proposal-review", "epic-reviewer", "reviewer"],
      ["child-architect", undefined, "architect"],
      ["complexity-reviewer", undefined, "reviewer"],
      ["scope-gate", "complexity-reviewer", "scope-complexity-reviewer"],
      ["orchestrator", undefined, "orchestrator"],
      ["implementation-review", "orchestrator", "reviewer"],
    ] as const;
    for (const [sessionID, parentSessionID, role] of sessions) {
      store.recordSession({
        sessionID,
        ...(parentSessionID ? { parentSessionID } : {}),
        observedAt: 1,
      });
      store.recordAssociation({
        receiptID: `${sessionID}-association`,
        sessionID,
        beadID:
          sessionID === "child-architect"
            ? "child"
            : sessionID.startsWith("epic-")
              ? "epic"
              : sessionID.includes("review") || sessionID === "architect"
                ? "standalone"
                : "epic",
        source: "selection",
        observedAt: 1,
      });
      store.startAction({ sessionID, actionID: "action", observedRole: role, startedAt: 10 });
      end(store, sessionID, "action", 20, 1);
    }

    const details = buildReportModels(store.readReportSnapshot(), {}, 30).reportDetail;
    expect(details.phases.find(({ phaseKey }) => phaseKey === "internal-gate")).toMatchObject({
      phaseLabel: "Internal gate",
      passCount: 2,
    });
    expect(renderReportDetailHtml(details)).toContain("Internal gate");
    expect(details.agents.find(({ agent }) => agent === "worker")).toMatchObject({
      activeMs: 10,
      passCount: 2,
    });
    expect(
      details.agents.some(
        ({ agent }) => agent === "test-scope-reviewer" || agent === "scope-complexity-reviewer",
      ),
    ).toBe(false);
    expect(details.passes.find(({ sessionID }) => sessionID === "test-gate")).toMatchObject({
      agent: "worker",
      phaseKey: "internal-gate",
    });
    expect(details.passes.find(({ sessionID }) => sessionID === "scope-gate")).toMatchObject({
      agent: "reviewer",
      phaseKey: "internal-gate",
    });
    expect(details.passes.find(({ sessionID }) => sessionID === "proposal-review")?.phaseKey).toBe(
      "scoping-decomposition",
    );
    expect(
      details.passes.find(({ sessionID }) => sessionID === "implementation-review")?.phaseKey,
    ).toBe("review");
    expect(
      details.passes.find(({ sessionID }) => sessionID === "epic-proposal-review")?.phaseKey,
    ).toBe("scoping-decomposition");
    expect(details.passes.find(({ sessionID }) => sessionID === "epic-architect")?.phaseKey).toBe(
      "scoping-decomposition",
    );
    expect(details.passes.find(({ sessionID }) => sessionID === "child-architect")?.phaseKey).toBe(
      "scoping-decomposition",
    );
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("derives post-boundary investigator time from the parent phase at that time", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "investigator-boundary", type: "feature", validatedAt: 1 });
    store.recordSession({ sessionID: "parent", observedAt: 1 });
    store.startAction({
      sessionID: "parent",
      actionID: "parent-work",
      observedRole: "worker",
      startedAt: 10,
    });
    store.recordAssociation({
      receiptID: "investigator-boundary-receipt",
      sessionID: "parent",
      beadID: "investigator-boundary",
      source: "creation",
      observedAt: 50,
    });
    end(store, "parent", "parent-work", 100, 1);
    store.recordSession({
      sessionID: "investigator",
      parentSessionID: "parent",
      observedAt: 55,
    });
    store.startAction({
      sessionID: "investigator",
      actionID: "investigate-after-boundary",
      observedRole: "investigator",
      startedAt: 60,
    });
    end(store, "investigator", "investigate-after-boundary", 80, 1);

    const phases = generateReport(store, { bead: "investigator-boundary" }, 110).report.phaseTotals;
    expect(phases.scoping).toEqual({ activeMs: 40, actionCount: 1 });
    expect(phases.implementation).toEqual({ activeMs: 70, actionCount: 2 });
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("inherits the nearest parent slice and falls back through unclassified ancestry", () => {
  const { directory, store } = fixture();
  try {
    store.recordTopology({ beadID: "ancestry", type: "feature", validatedAt: 1 });
    store.recordSession({ sessionID: "root", observedAt: 1 });
    store.recordSession({ sessionID: "middle", parentSessionID: "root", observedAt: 1 });
    store.recordSession({ sessionID: "investigator", parentSessionID: "middle", observedAt: 1 });
    for (const [sessionID, actionID, observedRole, startedAt, endedAt] of [
      ["root", "far-worker", "worker", 10, 20],
      ["root", "near-architect", "architect", 58, 70],
      ["middle", "unknown-parent", "unknown", 59, 70],
      ["investigator", "investigation", "investigator", 60, 80],
    ] as const) {
      store.recordAssociation({
        receiptID: `${actionID}-association`,
        sessionID,
        beadID: "ancestry",
        source: "selection",
        observedAt: startedAt,
      });
      store.startAction({
        sessionID,
        actionID,
        observedRole,
        startedAt,
        receiptID: `${actionID}-start`,
      });
      end(store, sessionID, actionID, endedAt, 1);
    }

    const report = generateReport(store, { bead: "ancestry" }, 100).report;
    expect(report.actions?.find(({ actionID }) => actionID === "investigation")?.phase).toBe(
      "scoping-decomposition",
    );
    expect(report.phaseTotals["scoping-decomposition"]).toEqual({ activeMs: 20, actionCount: 2 });
    expect(report.phaseTotals.implementation).toEqual({ activeMs: 10, actionCount: 1 });
    expect(report.warnings).toContain("unclassified activity is present");

    const source = store.readReportSnapshot();
    const sourceAction = (sessionID: string, actionID: string) =>
      source.actions.find(
        (action) => action.sessionID === sessionID && action.actionID === actionID,
      )!;
    const sourceSlice = (sessionID: string, actionID: string) =>
      source.slices.find((slice) => slice.sessionID === sessionID && slice.actionID === actionID)!;
    const collisionSnapshot: ReportSnapshot = {
      ...source,
      sessions: [
        { ...source.sessions.find(({ sessionID }) => sessionID === "root")!, sessionID: "a" },
        {
          ...source.sessions.find(({ sessionID }) => sessionID === "middle")!,
          sessionID: "a:b",
          parentSessionID: null,
        },
        {
          ...source.sessions.find(({ sessionID }) => sessionID === "investigator")!,
          parentSessionID: "a",
        },
      ],
      actions: [
        {
          ...sourceAction("root", "far-worker"),
          sessionID: "a",
          actionID: "b:c",
          observedRole: "worker",
        },
        {
          ...sourceAction("root", "near-architect"),
          sessionID: "a:b",
          actionID: "c",
          observedRole: "architect",
        },
        sourceAction("investigator", "investigation"),
      ],
      slices: [
        { ...sourceSlice("root", "far-worker"), sessionID: "a", actionID: "b:c" },
        { ...sourceSlice("root", "near-architect"), sessionID: "a:b", actionID: "c" },
        sourceSlice("investigator", "investigation"),
      ],
    };
    const collisionReport = buildReportModels(collisionSnapshot, { bead: "ancestry" }, 100).report;
    expect(
      collisionReport.actions?.find(({ actionID }) => actionID === "investigation")?.phase,
    ).toBe("implementation");
  } finally {
    disposeTrackerFixture({ directory, store });
  }
});

test("builds the current document and one clipped multi-segment report-detail pass without writes", () => {
  const snapshot: ReportSnapshot = {
    sessions: [
      {
        sessionID: "session-a",
        parentSessionID: null,
        projectLabel: "project-a",
        firstObservedAt: 1,
        lastObservedAt: 100,
      },
    ],
    actions: [
      {
        sessionID: "session-a",
        actionID: "pass-a",
        passNumber: 1,
        observedRole: "worker",
        phaseKey: "implementation",
        phaseLabel: "Implementation",
        repeatEligible: true,
        startedAt: 10,
        endedAt: 100,
        outcome: "completed",
        startReceiptID: null,
      },
      {
        sessionID: "session-a",
        actionID: "pass-b",
        passNumber: 2,
        observedRole: "worker",
        phaseKey: "implementation",
        phaseLabel: "Implementation",
        repeatEligible: true,
        startedAt: 60,
        endedAt: 80,
        outcome: "completed",
        startReceiptID: null,
      },
    ],
    slices: [
      {
        sliceID: 1,
        actionID: "pass-a",
        sessionID: "session-a",
        beadID: "bead-a",
        associationSource: "selection",
        startedAt: 10,
        endedAt: 20,
      },
      {
        sliceID: 2,
        actionID: "pass-a",
        sessionID: "session-a",
        beadID: "bead-a",
        associationSource: "selection",
        startedAt: 40,
        endedAt: 100,
      },
      {
        sliceID: 3,
        actionID: "pass-b",
        sessionID: "session-a",
        beadID: "bead-a",
        associationSource: "selection",
        startedAt: 60,
        endedAt: 80,
      },
    ],
    beads: [{ beadID: "bead-a", type: "feature", parentBeadID: null, validatedAt: 1 }],
    associations: [
      {
        receiptID: "association-a",
        sessionID: "session-a",
        beadID: "bead-a",
        source: "selection",
        observedAt: 1,
        sourceReceiptID: null,
      },
    ],
    closeouts: [],
    sourceHighWaterMark: 100,
  };

  const models = buildReportModels(snapshot, { bead: "bead-a", from: 15, to: 80 }, 120);
  expect(models.report).toMatchObject({
    kind: "standalone",
    selector: { bead: "bead-a", from: 15, to: 80 },
    metrics: { activeMs: 65, actionCount: 2 },
  });
  expect(models.reportDetail).toMatchObject({
    status: "Active — closeout not observed",
    projectLabel: "project-a",
    selection: { bead: "bead-a", from: 15, to: 80 },
    durations: { activeMs: 65 },
    scale: { startAt: 15, endAt: 80, durationMs: 65 },
  });
  expect(models.reportDetail.passes).toHaveLength(2);
  expect(models.reportDetail.passes[0]).toMatchObject({
    passNumber: 1,
    phaseKey: "implementation",
    color: "#cfe8ff",
    activeMs: 45,
  });
  expect(models.reportDetail.passes[0]?.segments).toEqual([
    {
      sliceID: 1,
      startedAt: 15,
      endedAt: 20,
      activeMs: 5,
      startPercent: 0,
      endPercent: (5 / 65) * 100,
      widthPercent: (5 / 65) * 100,
    },
    {
      sliceID: 2,
      startedAt: 40,
      endedAt: 80,
      activeMs: 40,
      startPercent: (25 / 65) * 100,
      endPercent: 100,
      widthPercent: 100 - (25 / 65) * 100,
    },
  ]);
  expect(models.reportDetail.repeats).toEqual([
    {
      sessionID: "session-a",
      agent: "worker",
      phaseLabel: "Implementation",
      passes: 2,
      repeated: true,
      passNumbers: [1, 2],
      count: 2,
      repeatCount: 1,
    },
  ]);
});

test("keeps interleaved session-local passes in absolute timeline order", () => {
  const timeline = [
    {
      sessionID: "worker-session",
      actionID: "worker-1",
      passNumber: 1,
      observedRole: "worker",
      phaseKey: "implementation",
      phaseLabel: "Implementation",
      startedAt: 10,
      endedAt: 20,
    },
    {
      sessionID: "review-session",
      actionID: "review-1",
      passNumber: 1,
      observedRole: "reviewer",
      phaseKey: "review",
      phaseLabel: "Review",
      startedAt: 30,
      endedAt: 40,
    },
    {
      sessionID: "integration-session",
      actionID: "integration-1",
      passNumber: 1,
      observedRole: "integration",
      phaseKey: "integration-validation",
      phaseLabel: "Integration validation",
      startedAt: 50,
      endedAt: 60,
    },
    {
      sessionID: "worker-session",
      actionID: "worker-2",
      passNumber: 2,
      observedRole: "worker",
      phaseKey: "implementation",
      phaseLabel: "Implementation",
      startedAt: 70,
      endedAt: 80,
    },
  ] as const;
  const snapshot: ReportSnapshot = {
    sessions: [...new Set(timeline.map(({ sessionID }) => sessionID))].map((sessionID) => ({
      sessionID,
      parentSessionID: null,
      projectLabel: "project-a",
      firstObservedAt: 1,
      lastObservedAt: 80,
    })),
    actions: timeline.map((action) => ({
      ...action,
      repeatEligible: false,
      outcome: "completed" as const,
      startReceiptID: null,
    })),
    slices: timeline.map((action, index) => ({
      sliceID: index + 1,
      actionID: action.actionID,
      sessionID: action.sessionID,
      beadID: "bead-a",
      associationSource: "selection" as const,
      startedAt: action.startedAt,
      endedAt: action.endedAt,
    })),
    beads: [{ beadID: "bead-a", type: "feature", parentBeadID: null, validatedAt: 1 }],
    associations: [],
    closeouts: [],
    sourceHighWaterMark: 80,
  };

  const detail = buildReportModels(snapshot, { bead: "bead-a" }, 100).reportDetail;
  expect(
    detail.passes.map(({ sessionID, passNumber, agent }) => [sessionID, passNumber, agent]),
  ).toEqual([
    ["worker-session", 1, "worker"],
    ["review-session", 1, "reviewer"],
    ["integration-session", 1, "integration"],
    ["worker-session", 2, "worker"],
  ]);
  expect(detail.passes.filter(({ passNumber }) => passNumber === 1)).toHaveLength(3);
  expect(detail.scale).toEqual({ startAt: 10, endAt: 80, durationMs: 70 });
  const html = renderReportDetailHtml(detail);
  expect(html).toContain(
    "P&lt;n&gt; labels are session-local action ordinals: they restart independently for each session and are not global workflow rounds.",
  );
  const labels = [
    "worker-session; session-local action ordinal P1; Implementation; worker",
    "review-session; session-local action ordinal P1; Review; reviewer",
    "integration-session; session-local action ordinal P1; Integration validation; integration",
    "worker-session; session-local action ordinal P2; Implementation; worker",
  ].map((label) => html.indexOf(`aria-label="${label}`));
  expect(labels.every((index) => index >= 0)).toBe(true);
  expect(labels[0]! < labels[1]! && labels[1]! < labels[2]! && labels[2]! < labels[3]!).toBe(true);
});

test("the pure builder validates selector shape while preserving explicit empty and unknown sessions", () => {
  const empty = emptySnapshot();
  expect(buildReportModels(empty, { sessions: [] }, 1).report.selector).toEqual({ sessions: [] });
  expect(
    buildReportModels(empty, { sessions: ["missing-session"] }, 1).report.metrics,
  ).toMatchObject({
    sessionCount: 0,
    actionCount: 0,
  });
  expect(() => buildReportModels(empty, { unsupported: true } as never, 1)).toThrow(
    /report selector contains unsupported keys/u,
  );
  expect(() => buildReportModels(empty, { sessions: "session-a" } as never, 1)).toThrow(
    /report session selector is invalid/u,
  );
  expect(() => buildReportModels(empty, { sessions: [1] } as never, 1)).toThrow(
    /report session selector is invalid/u,
  );
});

test("report-detail warnings include incomplete/unmapped passes and exclude non-repeatable or single passes", () => {
  const snapshot: ReportSnapshot = {
    sessions: [
      {
        sessionID: "session-a",
        parentSessionID: null,
        projectLabel: "project-a",
        firstObservedAt: 1,
        lastObservedAt: 30,
      },
    ],
    actions: [
      {
        sessionID: "session-a",
        actionID: "incomplete-pass",
        passNumber: 1,
        observedRole: "worker",
        phaseKey: "implementation",
        phaseLabel: "Implementation",
        repeatEligible: true,
        startedAt: 10,
        endedAt: null,
        outcome: "incomplete",
        startReceiptID: "receipt-a",
      },
      {
        sessionID: "session-a",
        actionID: "unmapped-pass",
        passNumber: 2,
        observedRole: "worker",
        phaseKey: "unmapped",
        phaseLabel: "Unmapped",
        repeatEligible: false,
        startedAt: 20,
        endedAt: 30,
        outcome: "completed",
        startReceiptID: null,
      },
    ],
    slices: [
      {
        sliceID: 1,
        actionID: "incomplete-pass",
        sessionID: "session-a",
        beadID: null,
        associationSource: null,
        startedAt: 10,
        endedAt: null,
      },
      {
        sliceID: 2,
        actionID: "unmapped-pass",
        sessionID: "session-a",
        beadID: null,
        associationSource: null,
        startedAt: 20,
        endedAt: 30,
      },
    ],
    beads: [],
    associations: [],
    closeouts: [],
    sourceHighWaterMark: 30,
  };
  const reportDetail = buildReportModels(snapshot, {}, 40).reportDetail;
  expect(reportDetail.warnings).toContain("incomplete pass in session-a");
  expect(reportDetail.warnings).toContain("unmapped agent in session-a");
  expect(reportDetail.repeats).toEqual([]);
  expect(reportDetail.incomplete).toBe(true);
  expect(reportDetail.unmapped).toBe(true);
});
