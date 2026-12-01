import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ForceGraph2D, { type ForceGraphMethods } from "react-force-graph-2d";
import {
  getConcept,
  getGaps,
  getInstances,
  getNeighbors,
  getOverview,
  type Concept,
  type ConceptDetail,
  type Expansion,
  type InstanceNode,
  type Overview,
  type Relation,
} from "./api";

// 옵시디언 그래프처럼: 올리면 이웃만 밝아지고 나머지는 부드럽게 흐려진다.
// 확대하면 사례 이름이 서서히 떠오르고, 오른쪽 위 톱니에서 그룹, 표시, 힘을 바꾼다.

const GROUP_COLOR: Record<string, string> = {
  주체: "#a88bfa",
  요청: "#e8a15c",
  "응대 사실": "#5fb3c9",
  "봇 설정": "#7dc99b",
  "브랜드 지식": "#e879a6",
  작업: "#d9c26a",
  "응대 흐름": "#f07167",
};
// 응대 흐름은 고객 한 턴이 도는 단계라 사례가 없는 게 정상이다. 빈 원 대신 네모로 그린다.
const FLOW_GROUP = "응대 흐름";
const isHollow = (node: { layer: string; count: number; group: string }) =>
  node.layer === "concept" && node.count === 0 && node.group !== FLOW_GROUP;
const C = {
  BG: "#1e1e1e",
  DIM_NODE: "#3a3a3a",
  LINK: "#6b6b6b",
  LINK_DIM: "#2a2a2a",
  LINK_INSTANCE: "#2c2c2c",
  LINK_HOT: "#a88bfa",
  ARROW: "#5a5a5a",
  TEXT: "#dcddde",
};
const FALLBACK = "#8a8d93";
const FONT = 'Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif';
const FADE = 0.16; // 한 프레임에 목표 밝기로 다가가는 정도
const DOUBLE_CLICK_MS = 320;
const FIT_MS = 500;
const FIT_PADDING = 70;
// 배치가 좁을 때 맞춤이 과하게 확대하면 원이 화면을 덮는다.
const MAX_FIT_ZOOM = 1.6;
const NODE_ZOOM_LIMIT = 1.6;
const INSTANCE_LINK = "instance_of";
const CROWDED = 40;
const INSTANCE_CHARGE = 0.08; // 사례가 밀어내는 힘은 개념의 이만큼
const INSTANCE_DISTANCE = 28; // 사례와 그 개념 사이 선 길이
const STORAGE_KEY = "pao.graph.settings";
const PANEL_KEY = "pao.graph.panel";

type Settings = {
  charge: number;
  linkDistance: number;
  center: number;
  nodeSize: number;
  linkWidth: number;
  labelZoom: number;
  arrows: boolean;
  linkLabels: boolean;
};

const DEFAULTS: Settings = {
  charge: 420,
  linkDistance: 90,
  center: 1,
  nodeSize: 1,
  linkWidth: 1,
  labelZoom: 1.4,
  arrows: true,
  linkLabels: true,
};

// 저장소가 막힌 창(사생활 보호 등)에서도 기본값으로 돈다.
const storage = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = window.localStorage.getItem(key);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // 저장 못 하면 이번 창에서만 쓴다.
    }
  },
};

type Node = {
  id: string;
  label: string;
  layer: "concept" | "instance";
  group: string;
  count: number;
  degree: number;
  alpha: number;
  concept?: Concept;
  instance?: InstanceNode;
  x?: number;
  y?: number;
  fx?: number;
  fy?: number;
};
type LinkEnd = string | Node;
type Link = {
  key: string;
  source: LinkEnd;
  target: LinkEnd;
  name: string;
  confidence: string;
  basis: string;
  alpha: number;
};

const endId = (end: LinkEnd) => (typeof end === "string" ? end : end.id);
const conceptNode = (id: string) => `concept:${id}`;

function mix(hex: string, alpha: number) {
  const a = Math.round(Math.max(0, Math.min(1, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");
  return `${hex}${a}`;
}

function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, size };
}

function radius(node: Node, settings: Settings) {
  const base =
    node.layer === "concept"
      ? 5 + Math.log10(node.count + 1) * 2.4
      : 2 + Math.min(4, Math.log10(node.degree + 1) * 1.6);
  return base * settings.nodeSize;
}

function ConfidenceTag({ value }: { value: string }) {
  if (!value || value === "확정") return null;
  const tone = value === "모름" ? "text-warn" : "text-muted";
  return <span className={`shrink-0 text-[11px] ${tone}`}>{value}</span>;
}

// ── 설정 칸 조각 ─────────────────────────────
function Section({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  return (
    <div className="border-b border-line last:border-b-0">
      <button
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 px-3 py-2 text-xs font-semibold text-muted hover:text-text"
      >
        <span className={`inline-block transition-transform ${open ? "rotate-90" : ""}`}>›</span>
        {title}
      </button>
      {open && <div className="space-y-2.5 px-3 pb-3">{children}</div>}
    </div>
  );
}

function Slider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block text-xs text-muted">
      <div className="mb-0.5 flex justify-between">
        <span>{props.label}</span>
        <span>{props.value}</span>
      </div>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(event) => props.onChange(Number(event.target.value))}
        className="w-full accent-accent"
      />
    </label>
  );
}

function Toggle({ label, value, onChange }: { label: string; value: boolean; onChange: (value: boolean) => void }) {
  return (
    <button
      onClick={() => onChange(!value)}
      className="flex w-full items-center justify-between text-xs text-muted hover:text-text"
    >
      <span>{label}</span>
      <span className={`relative h-4 w-7 rounded-full transition-colors ${value ? "bg-accent" : "bg-raised"}`}>
        <span
          className={`absolute top-0.5 h-3 w-3 rounded-full bg-text transition-all ${value ? "left-3.5" : "left-0.5"}`}
        />
      </span>
    </button>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h4 className="mb-1 mt-4 text-[11px] font-semibold tracking-wide text-muted">{children}</h4>;
}

// ── 본체 ────────────────────────────────────
export function GraphView() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConceptDetail | null>(null);
  const [query, setQuery] = useState("");
  const [hiddenGroups, setHiddenGroups] = useState<Set<string>>(new Set());
  const [firstTierOnly, setFirstTierOnly] = useState(false);
  const [gapsOn, setGapsOn] = useState(false);
  const [gapsText, setGapsText] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(0);
  const [totals, setTotals] = useState<Record<string, number>>({});
  // 사례를 펼친 개념. 오른쪽 칸 버튼과 두 번 누르기가 펼치기와 접기를 번갈아 한다.
  const [openConcepts, setOpenConcepts] = useState<Set<string>>(new Set());
  const [depth, setDepth] = useState(0); // 0 = 전체, 1, 2 = 고른 노드 주변만
  const [settings, setSettingsState] = useState<Settings>(() => ({
    ...DEFAULTS,
    ...storage.get<Partial<Settings>>(STORAGE_KEY, {}),
  }));
  const [panel, setPanel] = useState(() => storage.get(PANEL_KEY, false));
  const { ref, size } = useSize();
  const fg = useRef<ForceGraphMethods | undefined>(undefined);

  const setSettings = (patch: Partial<Settings>) =>
    setSettingsState((prev) => {
      const next = { ...prev, ...patch };
      storage.set(STORAGE_KEY, next);
      return next;
    });

  // force-graph가 위치를 객체에 적으므로, 펼쳐도 자리가 유지되게 객체를 계속 쓴다.
  const nodes = useRef(new Map<string, Node>());
  const links = useRef(new Map<string, Link>());

  useEffect(() => {
    getOverview()
      .then((data) => {
        nodes.current.clear();
        links.current.clear();
        for (const concept of data.concepts) {
          nodes.current.set(conceptNode(concept.id), {
            id: conceptNode(concept.id),
            label: concept.name,
            layer: "concept",
            group: concept.group,
            count: concept.count,
            degree: 0,
            alpha: 1,
            concept,
          });
        }
        data.relations.forEach((relation: Relation) => {
          const key = `${relation.source}|${relation.name}|${relation.target}`;
          links.current.set(key, {
            key,
            source: conceptNode(relation.source),
            target: conceptNode(relation.target),
            name: relation.name,
            confidence: relation.confidence,
            basis: relation.basis,
            alpha: 1,
          });
        });
        setOverview(data);
      })
      .catch((cause: Error) => setError(cause.message));
  }, []);

  const groupOf = useCallback(
    (conceptId: string) => nodes.current.get(conceptNode(conceptId))?.group ?? "",
    [],
  );

  const merge = useCallback(
    (expansion: Expansion) => {
      for (const node of expansion.nodes) {
        if (!nodes.current.has(node.id)) {
          nodes.current.set(node.id, {
            id: node.id,
            label: node.label,
            layer: "instance",
            group: groupOf(node.concept),
            count: 0,
            degree: node.degree,
            alpha: 1,
            instance: node,
          });
        }
        const toConcept = `${node.id}|${INSTANCE_LINK}`;
        if (!links.current.has(toConcept)) {
          links.current.set(toConcept, {
            key: toConcept,
            source: node.id,
            target: conceptNode(node.concept),
            name: INSTANCE_LINK,
            confidence: "확정",
            basis: "",
            alpha: 1,
          });
        }
      }
      for (const link of expansion.links) {
        const key = `${link.source}|${link.name}|${link.target}`;
        if (
          !links.current.has(key) &&
          nodes.current.has(link.source) &&
          nodes.current.has(link.target)
        ) {
          links.current.set(key, { key, ...link, basis: "", alpha: 1 });
        }
      }
      setExpanded((value) => value + 1);
    },
    [groupOf],
  );

  const collapse = () => {
    for (const [id, node] of nodes.current) {
      if (node.layer === "instance") nodes.current.delete(id);
    }
    for (const [key, link] of links.current) {
      if (!endId(link.source).startsWith("concept:") || !endId(link.target).startsWith("concept:")) {
        links.current.delete(key);
      }
    }
    setSelected(null);
    setDepth(0);
    setTotals({});
    setOpenConcepts(new Set());
    setExpanded((value) => value + 1);
  };

  // 한 개념의 사례만 걷는다. 그 사례에서 펼친 주변 가운데 다른 개념의 사례는 남는다.
  const collapseConcept = (conceptId: string) => {
    const removed = new Set<string>();
    for (const [id, node] of nodes.current) {
      if (node.layer === "instance" && node.instance?.concept === conceptId) {
        nodes.current.delete(id);
        removed.add(id);
      }
    }
    for (const [key, link] of links.current) {
      if (removed.has(endId(link.source)) || removed.has(endId(link.target))) links.current.delete(key);
    }
    if (selected && removed.has(selected)) {
      setSelected(null);
      setDepth(0);
    }
    setOpenConcepts((prev) => {
      const next = new Set(prev);
      next.delete(conceptId);
      return next;
    });
    setExpanded((value) => value + 1);
  };

  // 그룹마다 지금 그래프에 있는 노드 수. 톱니 칸에서 숨기기와 같이 보여 준다.
  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of nodes.current.values()) counts.set(node.group, (counts.get(node.group) ?? 0) + 1);
    return counts;
    // nodes는 ref라서 expanded로 다시 센다.
  }, [overview, expanded]);

  // 보이는 것만 추린다: 숨긴 그룹, 1차만, 고른 노드 주변만.
  const data = useMemo(() => {
    let shown = [...nodes.current.values()].filter(
      (n) =>
        !hiddenGroups.has(n.group) &&
        !(firstTierOnly && n.layer === "concept" && n.concept?.tier !== 1),
    );
    let ids = new Set(shown.map((n) => n.id));
    let kept = [...links.current.values()].filter(
      (l) => ids.has(endId(l.source)) && ids.has(endId(l.target)),
    );
    if (depth > 0 && selected && ids.has(selected)) {
      const keep = new Set([selected]);
      let frontier = new Set([selected]);
      for (let step = 0; step < depth; step++) {
        const next = new Set<string>();
        for (const link of kept) {
          const s = endId(link.source);
          const t = endId(link.target);
          if (frontier.has(s) && !keep.has(t)) (keep.add(t), next.add(t));
          if (frontier.has(t) && !keep.has(s)) (keep.add(s), next.add(s));
        }
        frontier = next;
      }
      shown = shown.filter((n) => keep.has(n.id));
      ids = keep;
      kept = kept.filter((l) => ids.has(endId(l.source)) && ids.has(endId(l.target)));
    }
    return { nodes: shown, links: kept };
    // nodes, links는 ref라서 expanded로 다시 계산한다.
  }, [overview, expanded, hiddenGroups, firstTierOnly, depth, selected]);

  // 힘 설정은 그래프가 그려진 다음에 걸어야 해서 한 프레임 미룬다.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const graphRef = fg.current;
      if (!graphRef) return;
      // 사례가 개념만큼 밀어내면 펼친 묶음 전체가 큰 덩어리로 본 그래프를 밀어내 멀리 떨어진다.
      // 사례는 약하게 밀고, 자기 개념에는 짧고 세게 묶는다.
      graphRef
        .d3Force("charge")
        ?.strength((raw: unknown) =>
          (raw as Node).layer === "instance" ? -settings.charge * INSTANCE_CHARGE : -settings.charge,
        );
      // d3 기본 선 세기는 1 / 양 끝 중 적은 선 수라서, 사례를 펼친 개념은 사례 선 때문에 본 그래프와의
      // 선이 거의 힘을 잃는다. 선 수를 셀 때 사례 선은 뺀다.
      const own = new Map<string, number>();
      for (const link of data.links) {
        if (link.name === INSTANCE_LINK) continue;
        for (const end of [endId(link.source), endId(link.target)]) own.set(end, (own.get(end) ?? 0) + 1);
      }
      graphRef
        .d3Force("link")
        ?.distance((raw: unknown) =>
          (raw as Link).name === INSTANCE_LINK ? INSTANCE_DISTANCE : settings.linkDistance,
        )
        .strength((raw: unknown) => {
          const link = raw as Link;
          if (link.name === INSTANCE_LINK) return 1;
          const s = own.get(endId(link.source)) ?? 1;
          const t = own.get(endId(link.target)) ?? 1;
          return 1 / Math.max(1, Math.min(s, t));
        });
      const center = graphRef.d3Force("center") as unknown as { strength?: (value: number) => void } | undefined;
      center?.strength?.(settings.center);
      graphRef.d3ReheatSimulation();
    });
    return () => cancelAnimationFrame(frame);
  }, [data, settings.charge, settings.linkDistance, settings.center, size.width > 0]);

  const fitView = useCallback(() => {
    const graphRef = fg.current;
    if (!graphRef) return;
    graphRef.zoomToFit(FIT_MS, FIT_PADDING);
    setTimeout(() => {
      if (graphRef.zoom() > MAX_FIT_ZOOM) graphRef.zoom(MAX_FIT_ZOOM, FIT_MS);
    }, FIT_MS + 50);
  }, []);

  const neighbors = useMemo(() => {
    const map = new Map<string, Set<string>>();
    const add = (a: string, b: string) => {
      if (!map.has(a)) map.set(a, new Set());
      map.get(a)!.add(b);
    };
    for (const link of data.links) {
      add(endId(link.source), endId(link.target));
      add(endId(link.target), endId(link.source));
    }
    return map;
  }, [data]);

  const focus = hover ?? selected;
  const focusCrowded = !!focus && (neighbors.get(focus)?.size ?? 0) > CROWDED;
  const needle = query.trim().toLowerCase();
  const isLit = (node: Node) => {
    if (gapsOn) return isHollow(node);
    if (needle) return node.label.toLowerCase().includes(needle);
    if (!focus) return true;
    return node.id === focus || (neighbors.get(focus)?.has(node.id) ?? false);
  };
  const isLinkHot = (link: Link) =>
    !!focus && !needle && !gapsOn && (endId(link.source) === focus || endId(link.target) === focus);
  const isLinkLit = (link: Link) => {
    if (gapsOn) return link.confidence !== "확정";
    if (needle) return false;
    return !focus || isLinkHot(link);
  };
  const matches = needle ? data.nodes.filter(isLit) : [];

  const current = selected ? (nodes.current.get(selected) ?? null) : null;

  const select = (id: string | null) => {
    setGapsOn(false);
    setSelected(id);
  };

  // 처음 배치가 끝나면, 그리고 주변만 보기를 바꾸면 한 번 맞춘다. 사례를 펼친 뒤에는 보던 자리를 지킨다.
  const hasInstances = data.nodes.some((n) => n.layer === "instance");
  const fitted = useRef("");
  const fitKey = depth > 0 ? `around|${depth}|${selected}` : hasInstances ? "" : "concepts";

  useEffect(() => {
    setDetail(null);
    if (!current?.concept) return;
    let alive = true;
    getConcept(current.concept.id)
      .then((value) => alive && setDetail(value))
      .catch((cause: Error) => setError(cause.message));
    return () => {
      alive = false;
    };
  }, [current]);

  const related = useMemo(() => {
    if (!current) return { out: [] as Link[], inc: [] as Link[] };
    const touching = [...links.current.values()].filter((l) => l.name !== INSTANCE_LINK);
    return {
      out: touching.filter((l) => endId(l.source) === current.id),
      inc: touching.filter((l) => endId(l.target) === current.id),
    };
    // links는 ref라서 expanded로 다시 고른다.
  }, [current, expanded]);

  const expandConcept = (concept: Concept) => {
    getInstances(concept.id)
      .then((expansion) => {
        merge(expansion);
        setTotals((prev) => ({ ...prev, [concept.id]: expansion.total }));
        setOpenConcepts((prev) => new Set(prev).add(concept.id));
      })
      .catch((cause: Error) => setError(cause.message));
  };

  const expandInstance = (id: string) => {
    getNeighbors(id)
      .then(merge)
      .catch((cause: Error) => setError(cause.message));
  };

  // 두 번 누르면 개념은 사례를 펼치거나 접고, 사례는 주변을 펼친다.
  const expand = (node: Node) => {
    if (node.concept && openConcepts.has(node.concept.id)) collapseConcept(node.concept.id);
    else if (node.concept && node.concept.count > 0) expandConcept(node.concept);
    if (node.instance) expandInstance(node.id);
  };

  const toggleGroup = (group: string) =>
    setHiddenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });

  const showGaps = () => {
    const next = !gapsOn;
    setGapsOn(next);
    if (next) {
      setSelected(null);
      setDepth(0);
      getGaps()
        .then(setGapsText)
        .catch((cause: Error) => setError(cause.message));
    }
  };

  const lastClick = useRef({ id: "", at: 0 });
  const nameOf = (id: string) => nodes.current.get(id)?.label ?? id;
  const groups = [
    ...Object.keys(GROUP_COLOR),
    ...[...groupCounts.keys()].filter((g) => g && !(g in GROUP_COLOR)),
  ];
  const instanceCount = data.nodes.filter((n) => n.layer === "instance").length;

  const RelationRow = ({ link, outgoing }: { link: Link; outgoing: boolean }) => {
    const other = outgoing ? endId(link.target) : endId(link.source);
    return (
      <button
        onClick={() => select(other)}
        title={[overview?.verbs[link.name], link.basis].filter(Boolean).join("\n")}
        className="flex w-full items-baseline gap-1.5 rounded px-1.5 py-1 text-left text-[13px] hover:bg-raised"
      >
        <span className="min-w-0 flex-1 break-words">
          {outgoing ? (
            <>
              <code className="text-[11px] text-accent">{link.name}</code> {nameOf(other)}
            </>
          ) : (
            <>
              {nameOf(other)} <code className="text-[11px] text-accent">{link.name}</code>
            </>
          )}
        </span>
        <ConfidenceTag value={link.confidence} />
      </button>
    );
  };

  return (
    <div className="flex h-full">
      <div ref={ref} className="relative min-w-0 flex-1 overflow-hidden" style={{ background: C.BG }}>
        {/* 위 왼쪽: 찾기와 보기 */}
        <div className="absolute left-3 right-14 top-3 z-10 flex flex-wrap items-center gap-1.5">
          <div className="relative">
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setQuery("");
                if (event.key === "Enter" && matches.length) {
                  setQuery("");
                  select(matches[0].id);
                }
              }}
              placeholder="찾기 (Enter 로 이동)"
              aria-label="찾기"
              className="w-48 rounded-md border border-line bg-panel/90 px-2.5 py-1 text-xs outline-none backdrop-blur focus:border-accent/60"
            />
            {needle && (
              <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] text-muted">
                {matches.length}
              </span>
            )}
          </div>
          <button
            onClick={() => setFirstTierOnly((value) => !value)}
            className={`rounded-md border border-line bg-panel/90 px-2 py-1 text-xs ${
              firstTierOnly ? "text-accent" : "text-muted hover:text-text"
            }`}
          >
            1차만
          </button>
          <button
            onClick={showGaps}
            className={`rounded-md border border-line bg-panel/90 px-2 py-1 text-xs ${
              gapsOn ? "text-warn" : "text-muted hover:text-text"
            }`}
          >
            빈 부분
          </button>
          {hasInstances && (
            <button
              onClick={collapse}
              className="rounded-md border border-line bg-panel/90 px-2 py-1 text-xs text-muted hover:text-accent"
            >
              사례 모두 접기
            </button>
          )}
          {depth > 0 && current && (
            <span className="flex items-center gap-1.5 rounded-md border border-accent/40 bg-accent/10 px-2 py-1 text-xs text-accent">
              {current.label} 주변 {depth}단계
              <button onClick={() => setDepth(0)} className="text-accent/70 hover:text-accent" aria-label="전체 보기">
                ✕
              </button>
            </span>
          )}
        </div>

        {/* 위 오른쪽: 설정 */}
        <button
          onClick={() => {
            setPanel(!panel);
            storage.set(PANEL_KEY, !panel);
          }}
          title="그래프 설정"
          aria-label="그래프 설정"
          className={`absolute right-3 top-3 z-20 flex h-7 w-7 items-center justify-center rounded-md border border-line bg-panel/90 backdrop-blur ${
            panel ? "text-accent" : "text-muted hover:text-text"
          }`}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
          </svg>
        </button>
        {panel && (
          <div className="absolute right-3 top-12 z-20 max-h-[calc(100%-4rem)] w-60 overflow-y-auto rounded-lg border border-line bg-panel/95 shadow-xl backdrop-blur">
            <Section title={`그룹 ${groups.length}`}>
              <div className="space-y-1">
                {groups.map((group) => (
                  <button
                    key={group}
                    onClick={() => toggleGroup(group)}
                    className={`flex w-full items-center gap-2 rounded px-1 py-0.5 text-xs hover:bg-raised ${
                      hiddenGroups.has(group) ? "opacity-40" : ""
                    }`}
                  >
                    <span className="h-2.5 w-2.5 rounded-full" style={{ background: GROUP_COLOR[group] ?? FALLBACK }} />
                    <span className="flex-1 text-left text-muted">{group}</span>
                    <span className="text-muted">{groupCounts.get(group) ?? 0}</span>
                  </button>
                ))}
              </div>
            </Section>
            <Section title="표시">
              <Toggle label="화살표" value={settings.arrows} onChange={(value) => setSettings({ arrows: value })} />
              <Toggle
                label="관계 이름 (올렸을 때)"
                value={settings.linkLabels}
                onChange={(value) => setSettings({ linkLabels: value })}
              />
              <Slider
                label="사례 이름이 보이는 확대"
                value={settings.labelZoom}
                min={0.3}
                max={4}
                step={0.1}
                onChange={(value) => setSettings({ labelZoom: value })}
              />
              <Slider
                label="노드 크기"
                value={settings.nodeSize}
                min={0.4}
                max={2.5}
                step={0.1}
                onChange={(value) => setSettings({ nodeSize: value })}
              />
              <Slider
                label="선 두께"
                value={settings.linkWidth}
                min={0.3}
                max={3}
                step={0.1}
                onChange={(value) => setSettings({ linkWidth: value })}
              />
            </Section>
            <Section title="힘">
              <Slider
                label="가운데로 모으는 힘"
                value={settings.center}
                min={0}
                max={1}
                step={0.05}
                onChange={(value) => setSettings({ center: value })}
              />
              <Slider
                label="밀어내는 힘"
                value={settings.charge}
                min={20}
                max={1200}
                step={10}
                onChange={(value) => setSettings({ charge: value })}
              />
              <Slider
                label="선 길이"
                value={settings.linkDistance}
                min={20}
                max={300}
                step={5}
                onChange={(value) => setSettings({ linkDistance: value })}
              />
              <div className="flex gap-2 pt-1">
                <button
                  onClick={fitView}
                  className="flex-1 rounded border border-line py-1 text-xs text-muted hover:text-text"
                >
                  화면에 맞추기
                </button>
                <button
                  onClick={() => {
                    setSettingsState(DEFAULTS);
                    storage.set(STORAGE_KEY, DEFAULTS);
                  }}
                  className="flex-1 rounded border border-line py-1 text-xs text-muted hover:text-text"
                >
                  기본값
                </button>
              </div>
            </Section>
          </div>
        )}

        {error && <div className="absolute left-3 top-12 z-10 text-sm text-warn">{error}</div>}
        <div className="pointer-events-none absolute bottom-3 left-3 z-10 text-xs text-muted">
          속이 빈 원은 사례가 없는 개념, 네모는 응대 흐름 단계, 점선은 확정 못 한 관계, 두 번 누르면 펼치기
        </div>

        {size.width > 0 && (
          <ForceGraph2D
            ref={fg as never}
            width={size.width}
            height={size.height}
            graphData={data as never}
            backgroundColor={C.BG}
            // 흐려지고 밝아지는 것을 계속 그리려면 멈추지 않아야 한다.
            autoPauseRedraw={false}
            cooldownTime={5000}
            d3VelocityDecay={0.32}
            nodeRelSize={1}
            minZoom={0.1}
            maxZoom={10}
            onEngineStop={() => {
              if (!fitKey || fitted.current === fitKey) return;
              fitted.current = fitKey;
              fitView();
            }}
            linkCurvature={(raw) => {
              const link = raw as unknown as Link;
              return endId(link.source) === endId(link.target) ? 0.6 : 0.08;
            }}
            linkWidth={(raw) => {
              const link = raw as unknown as Link;
              return (isLinkHot(link) ? 1.5 : 0.7) * settings.linkWidth;
            }}
            linkColor={(raw) => {
              const link = raw as unknown as Link;
              const hot = isLinkHot(link);
              const target = hot ? 1 : isLinkLit(link) ? 0.85 : 0.3;
              link.alpha += (target - link.alpha) * FADE;
              if (hot) return mix(C.LINK_HOT, link.alpha);
              if (link.name === INSTANCE_LINK) return C.LINK_INSTANCE;
              return link.alpha > 0.5 ? mix(C.LINK, link.alpha) : C.LINK_DIM;
            }}
            linkLineDash={(raw) => {
              const link = raw as unknown as Link;
              return link.confidence === "확정" ? null : [3, 3];
            }}
            linkDirectionalArrowLength={(raw) => {
              const link = raw as unknown as Link;
              return settings.arrows && link.name !== INSTANCE_LINK ? 3 * settings.linkWidth : 0;
            }}
            linkDirectionalArrowRelPos={0.92}
            linkDirectionalArrowColor={(raw) => (isLinkHot(raw as unknown as Link) ? C.LINK_HOT : C.ARROW)}
            linkCanvasObjectMode={() => "after"}
            linkCanvasObject={(raw, ctx, scale) => {
              const link = raw as unknown as Link;
              if (!settings.linkLabels || link.name === INSTANCE_LINK || !isLinkHot(link)) return;
              const source = link.source as Node;
              const target = link.target as Node;
              if (source.x === undefined || target.x === undefined) return;
              const x = (source.x + target.x) / 2;
              const y = ((source.y ?? 0) + (target.y ?? 0)) / 2;
              const fontSize = 9.5 / scale;
              ctx.font = `${fontSize}px ${FONT}`;
              const width = ctx.measureText(link.name).width;
              ctx.fillStyle = mix(C.BG, 0.85);
              ctx.fillRect(
                x - width / 2 - 2 / scale,
                y - fontSize / 2 - 1.5 / scale,
                width + 4 / scale,
                fontSize + 3 / scale,
              );
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillStyle = C.LINK_HOT;
              ctx.fillText(link.name, x, y);
            }}
            onNodeHover={(node) => {
              setHover((node as Node | null)?.id ?? null);
              if (ref.current) ref.current.style.cursor = node ? "pointer" : "default";
            }}
            onNodeClick={(raw) => {
              const node = raw as unknown as Node;
              const now = Date.now();
              if (lastClick.current.id === node.id && now - lastClick.current.at < DOUBLE_CLICK_MS) {
                lastClick.current = { id: "", at: 0 };
                expand(node);
                return;
              }
              lastClick.current = { id: node.id, at: now };
              select(node.id);
            }}
            onNodeDragEnd={(raw) => {
              const node = raw as unknown as Node;
              node.fx = undefined;
              node.fy = undefined;
            }}
            onBackgroundClick={() => {
              if (depth === 0) select(null);
            }}
            nodePointerAreaPaint={(raw, color, ctx, scale) => {
              const node = raw as unknown as Node;
              const r = radius(node, settings) * Math.min(1, NODE_ZOOM_LIMIT / scale);
              ctx.fillStyle = color;
              ctx.beginPath();
              ctx.arc(node.x ?? 0, node.y ?? 0, r + 3 / scale, 0, 2 * Math.PI);
              ctx.fill();
            }}
            nodeCanvasObject={(raw, ctx, scale) => {
              const node = raw as unknown as Node;
              const lit = isLit(node);
              node.alpha += ((lit ? 1 : 0.18) - node.alpha) * FADE;
              const a = node.alpha;
              // 확대해도 원은 일정 크기 이상 커지지 않는다.
              const r = radius(node, settings) * Math.min(1, NODE_ZOOM_LIMIT / scale);
              const x = node.x ?? 0;
              const y = node.y ?? 0;
              const base = GROUP_COLOR[node.group] ?? FALLBACK;
              const color = a > 0.2 ? mix(base, a) : C.DIM_NODE;
              const isFocus = node.id === focus;

              if (isFocus) {
                ctx.beginPath();
                ctx.arc(x, y, r + 4 / Math.sqrt(scale), 0, 2 * Math.PI);
                ctx.fillStyle = mix(base, 0.18);
                ctx.fill();
              }
              ctx.beginPath();
              if (node.group === FLOW_GROUP) ctx.rect(x - r * 0.85, y - r * 0.85, r * 1.7, r * 1.7);
              else ctx.arc(x, y, r, 0, 2 * Math.PI);
              if (isHollow(node)) {
                ctx.fillStyle = C.BG;
                ctx.fill();
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.4 / Math.max(1, scale);
                ctx.stroke();
              } else {
                ctx.fillStyle = color;
                ctx.fill();
              }

              // 개념 이름은 늘 보인다. 사례 이름은 확대가 기준을 넘으면 서서히, 올린 것과 이웃, 찾은 것은 바로 보인다.
              const zoomAlpha = Math.max(
                0,
                Math.min(1, (scale - settings.labelZoom * 0.75) / (settings.labelZoom * 0.35)),
              );
              // 이웃이 많으면(사례를 펼친 개념) 이웃 사례 이름까지 다 띄우면 글자가 덮인다. 그때는 확대를 따른다.
              const forced =
                isFocus ||
                (!!needle && lit) ||
                (!!focus && lit && (!focusCrowded || node.layer === "concept"));
              const labelAlpha = forced ? 1 : node.layer === "concept" ? a : zoomAlpha * a;
              if (labelAlpha < 0.05) return;
              const text = node.label.length > 24 ? `${node.label.slice(0, 24)}…` : node.label;
              const fontSize = (node.layer === "concept" || isFocus ? 12 : 10) / Math.min(scale, 2.4);
              ctx.font = `${isFocus ? "600 " : ""}${fontSize}px ${FONT}`;
              ctx.textAlign = "center";
              ctx.textBaseline = "top";
              ctx.fillStyle = mix(C.TEXT, labelAlpha);
              ctx.fillText(text, x, y + r + 2.5 / scale);
            }}
          />
        )}
      </div>

      {gapsOn && gapsText && (
        <aside className="w-96 shrink-0 overflow-y-auto whitespace-pre-wrap border-l border-line bg-panel p-4 text-xs leading-relaxed">
          {gapsText}
        </aside>
      )}

      {current && !gapsOn && (
        <aside className="w-80 shrink-0 overflow-y-auto border-l border-line bg-panel">
          <div className="sticky top-0 z-10 border-b border-line bg-panel px-4 pb-3 pt-3.5">
            <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted">
              <span className="h-2 w-2 rounded-full" style={{ background: GROUP_COLOR[current.group] ?? FALLBACK }} />
              {current.layer === "concept"
                ? `개념 / ${current.group}`
                : `사례 / ${nameOf(conceptNode(current.instance?.concept ?? ""))}`}
              <button
                onClick={() => {
                  setDepth(0);
                  select(null);
                }}
                className="ml-auto hover:text-text"
                aria-label="닫기"
              >
                ✕
              </button>
            </div>
            <h2 className="break-words text-base font-semibold leading-snug">{current.label}</h2>
            <div
              className="mt-3 flex w-fit rounded-md border border-line p-0.5 text-xs"
              title="고른 노드 주변만 보기"
            >
              {[0, 1, 2].map((value) => (
                <button
                  key={value}
                  onClick={() => setDepth(value)}
                  className={`rounded px-2 py-0.5 ${
                    depth === value ? "bg-raised text-accent" : "text-muted hover:text-text"
                  }`}
                >
                  {value === 0 ? "전체" : `주변 ${value}`}
                </button>
              ))}
            </div>
          </div>

          <div className="px-4 py-3">
            {detail && (
              <>
                <div className="mb-3 whitespace-pre-wrap break-words text-sm leading-relaxed">
                  {detail.body.replace(/^# .*\n+/, "")}
                </div>
                <dl className="mb-3 text-xs">
                  <dt className="text-muted">키</dt>
                  <dd className="mb-1 break-words">{detail.key}</dd>
                  <dt className="text-muted">정본</dt>
                  <dd className="break-words">{detail.owner}</dd>
                </dl>
                {openConcepts.has(detail.id) ? (
                  <button
                    onClick={() => collapseConcept(detail.id)}
                    className="mb-3 w-full rounded border border-accent/50 bg-accent/10 px-2 py-1 text-sm text-accent hover:bg-accent/20"
                  >
                    사례 접기
                  </button>
                ) : detail.count > 0 ? (
                  <button
                    onClick={() => expandConcept(detail)}
                    className="mb-3 w-full rounded border border-line bg-raised px-2 py-1 text-sm hover:border-accent hover:text-accent"
                  >
                    사례 펼치기 ({detail.count.toLocaleString()}개)
                  </button>
                ) : detail.group === FLOW_GROUP ? (
                  <div className="mb-3 text-xs text-muted">응대 흐름 단계라 사례가 없어요. 턴 하나가 이 흐름을 한 번 돌아요.</div>
                ) : (
                  <div className="mb-3 text-xs text-warn">아직 사례를 가져오지 못한 개념이에요.</div>
                )}
                {(totals[detail.id] ?? 0) > 120 && (
                  <div className="mb-3 text-xs text-muted">
                    연결이 많은 120개만 펼쳤어요. 전체 {totals[detail.id].toLocaleString()}개.
                  </div>
                )}
              </>
            )}

            {current.instance && (
              <>
                {current.instance.detail && (
                  <p className="mb-2 break-words text-sm leading-relaxed">{current.instance.detail}</p>
                )}
                {current.instance.source && (
                  <p className="mb-1 break-words text-xs text-muted">{current.instance.source}</p>
                )}
                {current.instance.real_key && (
                  <p className="mb-1 text-xs text-muted">키 {current.instance.real_key}</p>
                )}
                <button
                  onClick={() => expandInstance(current.id)}
                  className="mb-3 mt-2 w-full rounded border border-line bg-raised px-2 py-1 text-sm hover:border-accent hover:text-accent"
                >
                  주변 펼치기 ({current.instance.degree}개)
                </button>
              </>
            )}

            <Heading>나가는 관계 {related.out.length}</Heading>
            {related.out.length ? (
              related.out.map((link) => <RelationRow key={link.key} link={link} outgoing />)
            ) : (
              <p className="px-1.5 text-xs text-muted">없음</p>
            )}
            <Heading>들어오는 관계 {related.inc.length}</Heading>
            {related.inc.length ? (
              related.inc.map((link) => <RelationRow key={link.key} link={link} outgoing={false} />)
            ) : (
              <p className="px-1.5 text-xs text-muted">없음</p>
            )}
            <p className="mt-5 text-[11px] text-muted">관계에 올리면 동사 뜻과 근거가 나와요.</p>
          </div>
        </aside>
      )}

      {!current && !gapsOn && overview && (
        <aside className="hidden w-72 shrink-0 overflow-y-auto border-l border-line bg-panel px-4 py-4 text-[13px] text-muted lg:block">
          <h4 className="mb-2 text-[11px] font-semibold tracking-wide">온톨로지</h4>
          <div className="mb-4 grid grid-cols-3 gap-2">
            {[
              [overview.concepts.length, "개념"],
              [overview.relations.length, "관계"],
              [instanceCount, "펼친 사례"],
            ].map(([value, label]) => (
              <div key={label} className="rounded-md border border-line px-2.5 py-2">
                <div className="text-lg text-text">{Number(value).toLocaleString()}</div>
                <div className="text-[11px]">{label}</div>
              </div>
            ))}
          </div>
          <ul className="space-y-1.5 text-[12px] leading-relaxed">
            <li>노드에 올리면 이웃만 밝아져요</li>
            <li>누르면 여기 자세히, 두 번 누르면 펼치기</li>
            <li>고른 뒤 「주변 1, 2」로 그 둘레만 봐요</li>
            <li>찾기에서 Enter 면 처음 맞는 것으로 가요</li>
            <li>끌어서 옮기고, 휠로 확대</li>
            <li>톱니에서 그룹 숨기기, 힘 조절</li>
          </ul>
          {overview.generated_at && (
            <p className="mt-5 text-[11px]">빌드 {overview.generated_at.slice(0, 16).replace("T", " ")}</p>
          )}
        </aside>
      )}
    </div>
  );
}
