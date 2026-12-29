import { validateBeadID } from "../shared/validation.js";
import type {
  ActionOutcome,
  ActionRecord,
  ActivitySliceRecord,
  BeadRecord,
  BeadType,
  CloseoutRecordView,
  ReportSnapshot,
  SessionRecord,
} from "../tracking/models.js";
import {
  PRIVACY_NOTICE,
  PHASE_LABELS,
  REPORT_NOTICES,
  REPORTING_POLICY_VERSION,
  REPORT_PHASES,
  type ChildSummary,
  type InitiativeState,
  type LifecycleState,
  type NormalizedSelector,
  type PhaseMetric,
  type ReportDetailModel,
  type ReportDetailPass,
  type ReportDetailRepeatSignal,
  type ReportDetailTimelineSegment,
  type ReportDocument,
  type ReportKind,
  type ReportMetrics,
  type ReportModels,
  type ReportPhase,
  type ReportSelector,
} from "./models.js";

type Entry = {
  readonly slice: ActivitySliceRecord;
  readonly action: ActionRecord;
  readonly session: SessionRecord;
  readonly bead: BeadRecord | undefined;
  readonly activeMs: number;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly phase: ReportPhase;
};

type ClassificationIndexes = {
  readonly sessions: ReadonlyMap<string, SessionRecord>;
  readonly actionsBySessionAndID: ReadonlyMap<string, ReadonlyMap<string, ActionRecord>>;
  readonly firstActionBySession: ReadonlyMap<string, ActionRecord>;
  readonly slicesBySessionAndBead: ReadonlyMap<
    string,
    ReadonlyMap<string, readonly ActivitySliceRecord[]>
  >;
};

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(value)
  );
}

function timestamp(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new Error(`${name} must be a safe integer`);
  return value as number;
}

function normalizeSelector(input: ReportSelector): NormalizedSelector {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("report selector must be an object");
  const value = input as ReportSelector & Record<string, unknown>;
  const supportedKeys = new Set(["bead", "sessions", "from", "to"]);
  if (Reflect.ownKeys(input).some((key) => typeof key !== "string" || !supportedKeys.has(key)))
    throw new Error("report selector contains unsupported keys");
  const bead = value.bead === undefined ? undefined : validateBeadID(value.bead);
  if (value.sessions !== undefined && !Array.isArray(value.sessions))
    throw new Error("report session selector is invalid");
  const sessions = value.sessions === undefined ? undefined : [...new Set(value.sessions)].sort();
  if (sessions?.some((sessionID) => !isIdentifier(sessionID)))
    throw new Error("report session selector is invalid");
  const from = value.from === undefined ? undefined : timestamp(value.from, "from");
  const to = value.to === undefined ? undefined : timestamp(value.to, "to");
  if (from !== undefined && to !== undefined && to < from)
    throw new Error("report selector range is invalid");
  return {
    ...(bead === undefined ? {} : { bead }),
    ...(sessions ? { sessions } : {}),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  };
}

function emptyPhaseTotals(): Record<ReportPhase, PhaseMetric> {
  return Object.fromEntries(
    REPORT_PHASES.map((phase) => [phase, { activeMs: 0, actionCount: 0 }]),
  ) as Record<ReportPhase, PhaseMetric>;
}

function emptyOutcomes(): Record<ActionOutcome, number> {
  return { open: 0, completed: 0, failed: 0, interrupted: 0, incomplete: 0 };
}

function activeDuration(startedAt: number, endedAt: number | null, action: ActionRecord): number {
  if (action.endedAt === null || action.outcome === "open" || action.outcome === "incomplete")
    return 0;
  return Math.max(0, (endedAt ?? action.endedAt) - startedAt);
}

function phaseFor(
  slice: ActivitySliceRecord,
  action: ActionRecord,
  bead: BeadRecord | undefined,
  indexes: ClassificationIndexes,
  creationBoundaries: ReadonlyMap<string, number>,
  creationLineageSessions: ReadonlySet<string>,
  inherit = true,
): { phase: ReportPhase; warning: boolean } {
  if (!bead) return { phase: "unclassified", warning: true };
  if (
    action.observedRole === "test-scope-reviewer" ||
    action.observedRole === "scope-complexity-reviewer"
  )
    return { phase: "internal-gate", warning: false };
  if (action.observedRole === "unknown") return { phase: "unclassified", warning: true };
  if (action.observedRole === "reviewer") {
    const parentID = indexes.sessions.get(action.sessionID)?.parentSessionID;
    const parentRole = parentID
      ? indexes.firstActionBySession.get(parentID)?.observedRole
      : undefined;
    if (parentRole === "architect") return { phase: "scoping-decomposition", warning: false };
  }
  const preCreation =
    slice.associationSource !== null &&
    ["creation", "inherited-lane"].includes(slice.associationSource) &&
    creationLineageSessions.has(`${slice.sessionID}:${bead.beadID}`) &&
    (creationBoundaries.get(bead.beadID) ?? Number.POSITIVE_INFINITY) > slice.startedAt;
  if (preCreation) {
    if (["architect", "plan"].includes(action.observedRole))
      return { phase: "scoping-decomposition", warning: false };
    if (bead.parentBeadID === null) return { phase: "scoping", warning: false };
  }
  if (bead.type === "epic") {
    if (["architect", "plan"].includes(action.observedRole))
      return { phase: "scoping-decomposition", warning: false };
    if (action.observedRole === "orchestrator") return { phase: "coordination", warning: false };
  } else if (action.observedRole === "architect") {
    return { phase: "scoping-decomposition", warning: false };
  }
  const fixed: Partial<Record<string, ReportPhase>> = {
    orchestrator: "coordination",
    worker: "implementation",
    reviewer: "review",
    integration: "integration-validation",
    build: "build",
  };
  const fixedPhase = fixed[action.observedRole];
  if (fixedPhase) return { phase: fixedPhase, warning: false };
  if (action.observedRole === "investigator" && inherit) {
    let parentID = indexes.sessions.get(action.sessionID)?.parentSessionID ?? null;
    while (parentID) {
      const candidates = (indexes.slicesBySessionAndBead.get(parentID)?.get(bead.beadID) ?? [])
        .map((candidate) => {
          const candidateAction = indexes.actionsBySessionAndID
            .get(candidate.sessionID)
            ?.get(candidate.actionID);
          return candidateAction ? { candidate, candidateAction } : undefined;
        })
        .filter(
          (
            candidate,
          ): candidate is {
            candidate: ActivitySliceRecord;
            candidateAction: ActionRecord;
          } => candidate !== undefined,
        )
        .sort(
          (left, right) =>
            Math.abs(left.candidate.startedAt - slice.startedAt) -
            Math.abs(right.candidate.startedAt - slice.startedAt),
        );
      const parent = candidates[0];
      if (parent) {
        const inherited = phaseFor(
          { ...parent.candidate, startedAt: slice.startedAt, endedAt: slice.endedAt },
          parent.candidateAction,
          bead,
          indexes,
          creationBoundaries,
          creationLineageSessions,
          false,
        );
        if (inherited.phase !== "unclassified") return inherited;
      }
      parentID = indexes.sessions.get(parentID)?.parentSessionID ?? null;
    }
  }
  return { phase: "unclassified", warning: true };
}

function selectedSlice(
  slice: ActivitySliceRecord,
  action: ActionRecord,
  selector: NormalizedSelector,
  generatedAt: number,
): boolean {
  if (selector.sessions && !selector.sessions.includes(slice.sessionID)) return false;
  if (selector.bead && slice.beadID !== selector.bead) return false;
  const end =
    slice.endedAt ?? action.endedAt ?? (action.outcome === "open" ? generatedAt : slice.startedAt);
  return (
    (selector.from === undefined || end >= selector.from) &&
    (selector.to === undefined || slice.startedAt <= selector.to)
  );
}

function toEntry(
  slice: ActivitySliceRecord,
  action: ActionRecord,
  session: SessionRecord,
  bead: BeadRecord | undefined,
  selector: NormalizedSelector,
  generatedAt: number,
  indexes: ClassificationIndexes,
  creationBoundaries: ReadonlyMap<string, number>,
  creationLineageSessions: ReadonlySet<string>,
): Entry[] {
  const startedAt = Math.max(slice.startedAt, selector.from ?? slice.startedAt);
  const rawEnd =
    slice.endedAt ?? action.endedAt ?? (action.outcome === "open" ? generatedAt : null);
  const endedAt = rawEnd === null ? null : Math.min(rawEnd, selector.to ?? rawEnd);
  const boundary = bead === undefined ? undefined : creationBoundaries.get(bead.beadID);
  const creationLineage =
    bead !== undefined &&
    slice.associationSource !== null &&
    ["creation", "inherited-lane"].includes(slice.associationSource) &&
    creationLineageSessions.has(`${slice.sessionID}:${bead.beadID}`);
  const splitAt =
    creationLineage &&
    boundary !== undefined &&
    boundary > startedAt &&
    (endedAt === null || boundary < endedAt)
      ? boundary
      : undefined;
  const segments =
    splitAt === undefined
      ? [{ startedAt, endedAt }]
      : [
          { startedAt, endedAt: splitAt },
          { startedAt: splitAt, endedAt },
        ];
  return segments.map(({ startedAt: segmentStart, endedAt: segmentEnd }) => ({
    slice,
    action,
    session,
    bead,
    activeMs: activeDuration(segmentStart, segmentEnd, action),
    startedAt: segmentStart,
    endedAt: segmentEnd,
    phase: phaseFor(
      { ...slice, startedAt: segmentStart, endedAt: segmentEnd },
      action,
      bead,
      indexes,
      creationBoundaries,
      creationLineageSessions,
    ).phase,
  }));
}

function metrics(
  entries: readonly Entry[],
  elapsedMs: number,
): { metrics: ReportMetrics; phaseTotals: Record<ReportPhase, PhaseMetric>; warnings: string[] } {
  const phaseTotals = emptyPhaseTotals();
  const phaseActions = new Map<ReportPhase, Set<string>>();
  const actionEntries = new Map<string, ActionRecord>();
  const sessions = new Set<string>();
  let activeMs = 0;
  let hasUnclassified = false;
  for (const entry of entries) {
    const actionKey = `${entry.action.sessionID}:${entry.action.actionID}`;
    actionEntries.set(actionKey, entry.action);
    sessions.add(entry.session.sessionID);
    activeMs += entry.activeMs;
    phaseTotals[entry.phase] = {
      activeMs: phaseTotals[entry.phase].activeMs + entry.activeMs,
      actionCount: 0,
    };
    const actionSet = phaseActions.get(entry.phase) ?? new Set<string>();
    actionSet.add(actionKey);
    phaseActions.set(entry.phase, actionSet);
    hasUnclassified ||= entry.phase === "unclassified";
  }
  for (const [phase, actionSet] of phaseActions)
    phaseTotals[phase] = { ...phaseTotals[phase], actionCount: actionSet.size };
  const outcomes = emptyOutcomes();
  for (const action of actionEntries.values()) outcomes[action.outcome] += 1;
  const warnings = hasUnclassified ? ["unclassified activity is present"] : [];
  if (outcomes.open + outcomes.incomplete > 0)
    warnings.push("open or incomplete actions have zero active time");
  return {
    metrics: {
      activeMs,
      elapsedMs,
      sessionCount: sessions.size,
      actionCount: actionEntries.size,
      outcomes,
    },
    phaseTotals,
    warnings,
  };
}

function workWindow(
  entries: readonly Entry[],
  generatedAt: number,
): { startAt: number | null; endAt: number | null; durationMs: number; open: boolean } {
  if (entries.length === 0) return { startAt: null, endAt: null, durationMs: 0, open: false };
  const startAt = Math.min(...entries.map((entry) => entry.startedAt));
  const open = entries.some(
    (entry) => entry.action.outcome === "open" && entry.action.endedAt === null,
  );
  const endAt = open
    ? generatedAt
    : Math.max(...entries.map((entry) => entry.endedAt ?? entry.startedAt));
  return { startAt, endAt, durationMs: Math.max(0, endAt - startAt), open };
}

function initiativeWindow(
  entries: readonly Entry[],
  closedAt: number | undefined,
  generatedAt: number,
): { startAt: number | null; endAt: number | null; durationMs: number; open: boolean } {
  if (entries.length === 0) return { startAt: null, endAt: null, durationMs: 0, open: false };
  const startAt = Math.min(...entries.map((entry) => entry.startedAt));
  const endAt = closedAt ?? generatedAt;
  return {
    startAt,
    endAt,
    durationMs: Math.max(0, endAt - startAt),
    open: closedAt === undefined,
  };
}

function creationPolicy(
  associations: readonly {
    readonly receiptID: string;
    readonly sessionID: string;
    readonly beadID: string;
    readonly source: string;
    readonly observedAt: number;
    readonly sourceReceiptID?: string | null;
  }[],
  beads: readonly BeadRecord[],
): { boundaries: Map<string, number>; lineageSessions: Set<string> } {
  // Derive the boundary from immutable receipts; no workflow phase is persisted.
  const beadMap = new Map(beads.map((bead) => [bead.beadID, bead]));
  const eligibleReceipts = new Set<string>();
  const boundaries = new Map<string, number>();
  for (const association of associations) {
    if (association.source !== "creation" || beadMap.get(association.beadID)?.parentBeadID !== null)
      continue;
    eligibleReceipts.add(association.receiptID);
    boundaries.set(
      association.beadID,
      Math.min(
        boundaries.get(association.beadID) ?? Number.POSITIVE_INFINITY,
        association.observedAt,
      ),
    );
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const association of associations) {
      if (
        association.sourceReceiptID &&
        eligibleReceipts.has(association.sourceReceiptID) &&
        !eligibleReceipts.has(association.receiptID)
      ) {
        eligibleReceipts.add(association.receiptID);
        changed = true;
      }
    }
  }
  return {
    boundaries,
    lineageSessions: new Set(
      associations
        .filter((association) => eligibleReceipts.has(association.receiptID))
        .map((association) => `${association.sessionID}:${association.beadID}`),
    ),
  };
}

function lifecycleState(
  beadID: string,
  closeouts: readonly CloseoutRecordView[],
  active: boolean,
): LifecycleState {
  if (closeouts.some((closeout) => closeout.beadID === beadID)) return "Closeout complete";
  return active ? "Active — closeout not observed" : "Not started";
}

const REPORT_DETAIL_PHASE_COLORS = [
  "#cfe8ff",
  "#d9f2d9",
  "#ffe4b5",
  "#eadcff",
  "#ffd6e7",
  "#d8f3f0",
] as const;

function reportDetailPhaseColor(phaseKey: string): string {
  let hash = 0;
  for (const character of phaseKey) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return REPORT_DETAIL_PHASE_COLORS[(hash >>> 0) % REPORT_DETAIL_PHASE_COLORS.length]!;
}

function displayedRole(
  action: ActionRecord,
  sessions: readonly SessionRecord[],
  actions: readonly ActionRecord[],
): string {
  if (
    action.observedRole !== "test-scope-reviewer" &&
    action.observedRole !== "scope-complexity-reviewer"
  )
    return action.observedRole;
  const parentSessionID = sessions.find(
    (session) => session.sessionID === action.sessionID,
  )?.parentSessionID;
  return (
    (parentSessionID
      ? actions.find((candidate) => candidate.sessionID === parentSessionID)?.observedRole
      : undefined) ?? (action.observedRole === "test-scope-reviewer" ? "worker" : "reviewer")
  );
}

function buildReportDetail(
  entries: readonly Entry[],
  report: ReportDocument,
  closeouts: readonly CloseoutRecordView[],
  sourceSessions: readonly SessionRecord[],
  sourceActions: readonly ActionRecord[],
  now: number,
): ReportDetailModel {
  const actionEntries = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = `${entry.action.sessionID}:${entry.action.actionID}`;
    actionEntries.set(key, [...(actionEntries.get(key) ?? []), entry]);
  }
  const passes = [...actionEntries.values()]
    .flatMap((passEntries) => {
      const byPhase = new Map<ReportPhase, Entry[]>();
      for (const entry of passEntries)
        byPhase.set(entry.phase, [...(byPhase.get(entry.phase) ?? []), entry]);
      return [...byPhase.values()].map((phaseEntries) => {
        const first = phaseEntries[0]!;
        const segments = phaseEntries
          .slice()
          .sort(
            (left, right) =>
              left.startedAt - right.startedAt || left.slice.sliceID - right.slice.sliceID,
          );
        const startAt = Math.min(...segments.map((entry) => entry.startedAt));
        const endAt = Math.max(...segments.map((entry) => entry.endedAt ?? entry.startedAt));
        return {
          first,
          startAt,
          endAt,
          activeMs: segments.reduce((total, entry) => total + entry.activeMs, 0),
          segments,
        };
      });
    })
    .sort(
      (left, right) =>
        left.startAt - right.startAt ||
        left.first.action.sessionID.localeCompare(right.first.action.sessionID) ||
        left.first.action.passNumber - right.first.action.passNumber ||
        left.first.action.actionID.localeCompare(right.first.action.actionID),
    );

  const scaleStart =
    entries.length === 0 ? null : Math.min(...entries.map((entry) => entry.startedAt));
  const scaleEnd =
    entries.length === 0
      ? null
      : Math.max(...entries.map((entry) => entry.endedAt ?? entry.startedAt));
  const scaleDuration =
    scaleStart === null || scaleEnd === null ? 0 : Math.max(0, scaleEnd - scaleStart);
  const percent = (value: number): number =>
    scaleDuration === 0 ? 0 : ((value - scaleStart!) / scaleDuration) * 100;
  const timeline = (entry: Entry): ReportDetailTimelineSegment => {
    const endedAt = entry.endedAt;
    const visibleEnd = endedAt ?? entry.startedAt;
    return {
      sliceID: entry.slice.sliceID,
      startedAt: entry.startedAt,
      endedAt,
      activeMs: entry.activeMs,
      startPercent: percent(entry.startedAt),
      endPercent: percent(visibleEnd),
      widthPercent: Math.max(0, percent(visibleEnd) - percent(entry.startedAt)),
    };
  };
  const reportDetailPasses: ReportDetailPass[] = passes.map(
    ({ first, endAt, activeMs, segments }) => ({
      passNumber: first.action.passNumber,
      sessionID: first.action.sessionID,
      actionID: first.action.actionID,
      agent: displayedRole(first.action, sourceSessions, sourceActions),
      phaseKey: first.phase,
      phaseLabel: PHASE_LABELS[first.phase],
      color: reportDetailPhaseColor(first.phase),
      outcome: first.action.outcome,
      startedAt: Math.min(...segments.map((entry) => entry.startedAt)),
      endedAt: first.action.endedAt === null ? null : endAt,
      activeMs,
      segments: segments.map(timeline),
    }),
  );

  const phases = new Map<
    string,
    { phaseKey: string; phaseLabel: string; color: string; activeMs: number; passCount: number }
  >();
  const agents = new Map<string, { agent: string; activeMs: number; passCount: number }>();
  const phasePasses = new Map<ReportPhase, Set<string>>();
  const agentPasses = new Map<string, Set<string>>();
  const sessions = new Map<
    string,
    {
      sessionID: string;
      projectLabel: string;
      activeMs: number;
      passCount: number;
      outcomes: Record<ActionOutcome, number>;
    }
  >();
  for (const pass of passes) {
    const first = pass.first;
    const phaseKey = first.phase;
    const phase = phases.get(phaseKey);
    const actionKey = `${first.action.sessionID}:${first.action.actionID}`;
    const phaseActionKeys = phasePasses.get(phaseKey) ?? new Set<string>();
    phaseActionKeys.add(actionKey);
    phasePasses.set(phaseKey, phaseActionKeys);
    phases.set(phaseKey, {
      phaseKey,
      phaseLabel: PHASE_LABELS[first.phase],
      color: reportDetailPhaseColor(phaseKey),
      activeMs: (phase?.activeMs ?? 0) + pass.activeMs,
      passCount: phaseActionKeys.size,
    });
    const agent = displayedRole(first.action, sourceSessions, sourceActions);
    const agentTotal = agents.get(agent);
    const agentActionKeys = agentPasses.get(agent) ?? new Set<string>();
    agentActionKeys.add(actionKey);
    agentPasses.set(agent, agentActionKeys);
    agents.set(agent, {
      agent,
      activeMs: (agentTotal?.activeMs ?? 0) + pass.activeMs,
      passCount: agentActionKeys.size,
    });
  }
  for (const entries of actionEntries.values()) {
    const first = entries[0]!;
    const session = sessions.get(first.action.sessionID);
    const outcomes = { ...(session?.outcomes ?? emptyOutcomes()) };
    outcomes[first.action.outcome] += 1;
    sessions.set(first.action.sessionID, {
      sessionID: first.action.sessionID,
      projectLabel: first.session.projectLabel,
      activeMs:
        (session?.activeMs ?? 0) + entries.reduce((total, entry) => total + entry.activeMs, 0),
      passCount: (session?.passCount ?? 0) + 1,
      outcomes,
    });
  }

  const repeatGroups = new Map<string, number[]>();
  for (const entries of actionEntries.values()) {
    const first = entries[0]!;
    if (!first.action.repeatEligible) continue;
    const key = `${first.action.sessionID}\u0000${displayedRole(first.action, sourceSessions, sourceActions)}`;
    const group = repeatGroups.get(key) ?? [];
    group.push(first.action.passNumber);
    repeatGroups.set(key, group);
  }
  const repeats: ReportDetailRepeatSignal[] = [...repeatGroups.entries()]
    .filter(([, passNumbers]) => passNumbers.length > 1)
    .map(([key, passNumbers]) => {
      const [sessionID, agent] = key.split("\u0000", 2) as [string, string];
      const repeatedPass = passes.find(
        (pass) =>
          pass.first.action.sessionID === sessionID &&
          displayedRole(pass.first.action, sourceSessions, sourceActions) === agent &&
          pass.first.action.repeatEligible,
      );
      return {
        sessionID,
        agent,
        phaseLabel:
          repeatedPass === undefined ? "Unmapped" : PHASE_LABELS[repeatedPass.first.phase],
        passes: passNumbers.length,
        repeated: true,
        passNumbers: [...passNumbers].sort((left, right) => left - right),
        count: passNumbers.length,
        repeatCount: passNumbers.length - 1,
      };
    })
    .sort(
      (left, right) =>
        left.sessionID.localeCompare(right.sessionID) || left.agent.localeCompare(right.agent),
    );

  const projectLabels = [...new Set(entries.map((entry) => entry.session.projectLabel))].sort();
  const incomplete = passes.some(({ first }) => first.action.outcome === "incomplete");
  const unmapped = passes.some(({ first }) => first.phase === "unclassified");
  const warnings = [
    ...new Set([
      ...report.warnings,
      ...passes.flatMap(({ first }) => [
        ...(first.action.outcome === "incomplete"
          ? [`incomplete pass in ${first.action.sessionID}`]
          : []),
        ...(first.phase === "unclassified" ? [`unmapped agent in ${first.action.sessionID}`] : []),
      ]),
    ]),
  ].sort();
  const finalizedAt =
    report.beadID === undefined
      ? null
      : (closeouts.find((closeout) => closeout.beadID === report.beadID)?.closedAt ?? null);
  return {
    kind: report.kind,
    ...(report.beadID === undefined ? {} : { beadID: report.beadID }),
    status: report.lifecycleState,
    generatedAt: now,
    finalizedAt,
    selection: report.selector,
    metrics: report.metrics,
    phaseTotals: report.phaseTotals,
    ...(report.children === undefined ? {} : { children: report.children }),
    projectLabel: projectLabels.length === 1 ? projectLabels[0]! : null,
    projectLabels,
    durations: {
      activeMs: passes.reduce((total, pass) => total + pass.activeMs, 0),
      elapsedMs: report.elapsed.durationMs,
    },
    phases: [...phases.values()],
    agents: [...agents.values()],
    sessions: [...sessions.values()].sort((left, right) =>
      left.sessionID.localeCompare(right.sessionID),
    ),
    passes: reportDetailPasses,
    scale: { startAt: scaleStart, endAt: scaleEnd, durationMs: scaleDuration },
    repeats,
    incomplete,
    unmapped,
    warnings,
  };
}

/** Build both report projections from one immutable snapshot without writing. */
export function buildReportModels(
  snapshot: ReportSnapshot,
  input: ReportSelector = {},
  generatedAt = Date.now(),
): ReportModels {
  const now = timestamp(generatedAt, "generatedAt");
  const selector = normalizeSelector(input);
  const { sessions, actions, slices, beads, closeouts } = snapshot;
  const beadMap = new Map(beads.map((bead) => [bead.beadID, bead]));
  const actionMap = new Map(
    actions.map((action) => [`${action.sessionID}:${action.actionID}`, action]),
  );
  const sessionMap = new Map(sessions.map((session) => [session.sessionID, session]));
  const actionsBySessionAndID = new Map<string, Map<string, ActionRecord>>();
  const firstActionBySession = new Map<string, ActionRecord>();
  for (const action of actions) {
    const byActionID = actionsBySessionAndID.get(action.sessionID) ?? new Map();
    if (!byActionID.has(action.actionID)) byActionID.set(action.actionID, action);
    actionsBySessionAndID.set(action.sessionID, byActionID);
    if (!firstActionBySession.has(action.sessionID))
      firstActionBySession.set(action.sessionID, action);
  }
  const slicesBySessionAndBead = new Map<string, Map<string, ActivitySliceRecord[]>>();
  for (const slice of slices) {
    if (slice.beadID === null) continue;
    const byBead = slicesBySessionAndBead.get(slice.sessionID) ?? new Map();
    const group = byBead.get(slice.beadID) ?? [];
    group.push(slice);
    byBead.set(slice.beadID, group);
    slicesBySessionAndBead.set(slice.sessionID, byBead);
  }
  const indexes: ClassificationIndexes = {
    sessions: sessionMap,
    actionsBySessionAndID,
    firstActionBySession,
    slicesBySessionAndBead,
  };
  const creation = creationPolicy(snapshot.associations, beads);
  const selectedEntries = slices
    .filter((slice) => {
      const action = actionMap.get(`${slice.sessionID}:${slice.actionID}`);
      return (
        action !== undefined && selectedSlice(slice, action, { ...selector, bead: undefined }, now)
      );
    })
    .flatMap((slice) => {
      const action = actionMap.get(`${slice.sessionID}:${slice.actionID}`)!;
      return toEntry(
        slice,
        action,
        sessionMap.get(slice.sessionID)!,
        slice.beadID === null ? undefined : beadMap.get(slice.beadID),
        selector,
        now,
        indexes,
        creation.boundaries,
        creation.lineageSessions,
      );
    })
    .sort(
      (left, right) => left.startedAt - right.startedAt || left.slice.sliceID - right.slice.sliceID,
    );
  const entries =
    selector.bead === undefined
      ? selectedEntries
      : selectedEntries.filter((entry) => entry.slice.beadID === selector.bead);
  const selectedBead = selector.bead === undefined ? undefined : beadMap.get(selector.bead);
  if (selector.bead !== undefined && !selectedBead)
    throw new Error("report bead is not locally validated");
  const kind: ReportKind =
    selector.bead === undefined
      ? "sessions"
      : selectedBead!.type === "epic"
        ? "epic"
        : selectedBead!.parentBeadID === null
          ? "standalone"
          : "child";
  const window = workWindow(entries, now);
  const calculated = metrics(entries, window.durationMs);
  let reportMetrics = calculated.metrics;
  let phaseTotals = calculated.phaseTotals;
  let warnings = calculated.warnings;
  let elapsed = window;
  let children: ChildSummary[] | undefined;
  let initiativeState: InitiativeState | undefined;

  if (kind === "epic") {
    const directEntries = entries.filter((entry) => entry.bead?.beadID === selectedBead!.beadID);
    const epicCloseout = closeouts.find(
      (closeout) => closeout.beadID === selectedBead!.beadID && closeout.kind === "epic",
    );
    const directWindow = initiativeWindow(directEntries, epicCloseout?.closedAt, now);
    initiativeState =
      directEntries.length === 0
        ? "not-started"
        : epicCloseout === undefined
          ? "open"
          : "closeout-bounded";
    const direct = metrics(directEntries, directWindow.durationMs);
    const childRecords = beads.filter((bead) => bead.parentBeadID === selectedBead!.beadID);
    const childWarnings: string[] = [];
    children = childRecords.map((childRecord) => {
      const childEntries = selectedEntries.filter(
        (entry) => entry.slice.beadID === childRecord.beadID,
      );
      const childWindow = workWindow(childEntries, now);
      const child = metrics(childEntries, childWindow.durationMs);
      childWarnings.push(...child.warnings);
      return {
        beadID: childRecord.beadID,
        type: childRecord.type as Exclude<BeadType, "epic">,
        lifecycleState: lifecycleState(childRecord.beadID, closeouts, childEntries.length > 0),
        metrics: child.metrics,
        phaseTotals: child.phaseTotals,
      };
    });
    const summedChildActiveMs = children.reduce(
      (total, child) => total + child.metrics.activeMs,
      0,
    );
    phaseTotals = direct.phaseTotals;
    warnings = [
      ...new Set([
        ...direct.warnings,
        ...childWarnings,
        ...children.flatMap((child) =>
          child.metrics.outcomes.open + child.metrics.outcomes.incomplete > 0
            ? ["open or incomplete actions have zero active time"]
            : [],
        ),
      ]),
    ];
    elapsed = directWindow;
    reportMetrics = {
      ...direct.metrics,
      elapsedMs: directWindow.durationMs,
      directActiveMs: direct.metrics.activeMs,
      summedChildActiveMs,
      combinedActiveMs: direct.metrics.activeMs + summedChildActiveMs,
      initiativeElapsedMs: directWindow.durationMs,
    };
  }

  const report: ReportDocument = {
    policyVersion: REPORTING_POLICY_VERSION,
    generatedAt: now,
    privacyNotice: PRIVACY_NOTICE,
    notices: REPORT_NOTICES,
    selector,
    kind,
    ...(selector.bead === undefined ? {} : { beadID: selector.bead }),
    lifecycleState:
      selector.bead === undefined
        ? "Not applicable"
        : lifecycleState(selector.bead, closeouts, entries.length > 0),
    metrics: reportMetrics,
    phaseTotals,
    warnings: [...new Set(warnings)].sort(),
    ...(initiativeState === undefined ? {} : { initiativeState }),
    elapsed,
    ...(kind === "epic"
      ? { children }
      : {
          sessions: [...new Set(entries.map((entry) => entry.session.sessionID))]
            .map((sessionID) => {
              const selected = entries.filter((entry) => entry.session.sessionID === sessionID);
              return {
                sessionID,
                activeMs: selected.reduce((total, entry) => total + entry.activeMs, 0),
                actionCount: new Set(selected.map((entry) => entry.action.actionID)).size,
              };
            })
            .sort((left, right) => left.sessionID.localeCompare(right.sessionID)),
          actions: entries.map((entry) => ({
            sliceID: entry.slice.sliceID,
            sessionID: entry.session.sessionID,
            actionID: entry.action.actionID,
            role: entry.action.observedRole,
            phase: entry.phase,
            startedAt: entry.startedAt,
            endedAt: entry.endedAt,
            outcome: entry.action.outcome,
            activeMs: entry.activeMs,
          })),
        }),
  };
  const reportDetailEntries =
    kind === "epic"
      ? [
          ...entries,
          ...children!.flatMap((child) =>
            selectedEntries.filter((entry) => entry.slice.beadID === child.beadID),
          ),
        ]
      : entries;
  return {
    selector,
    report,
    reportDetail: buildReportDetail(reportDetailEntries, report, closeouts, sessions, actions, now),
  };
}
