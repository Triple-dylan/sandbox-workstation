import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Simulation } from 'd3-force';
import { Compass, Folder, Lock } from 'lucide-react';
import { KindIcon, ago, excerpt, kindName } from '../../app/util.tsx';
import type { GraphFilter } from '../../app/saved.ts';
import { useWorkspace } from '../../app/workspace.tsx';
import { Avatar, Character } from '../agents/Character.tsx';
import { agentLabel, jobsOutsideRail, workOutsideRail } from '../../app/scope.ts';
import { talkTo } from '../../app/agentChat.ts';
import { orbitLayout, orbitersOf, type OrbitLayout } from './orbiters.ts';
import { graphOf, noFilter, overviewOf, relationsOf, type GraphNode } from './tree.ts';
import {
  createCampaignOsSimulation,
  enforceHierarchyOrbits,
  type ForceSimLink,
  type ForceSimNode,
} from './force-sim.ts';
import {
  DEFAULT_GRAPH_PHYSICS,
  DRAG_ALPHA_TARGET,
  HUB_ORBIT_MAX,
  IDLE_DRIFT_RAD_PER_SEC,
  IDLE_SIMMER_ALPHA,
  STRUCTURAL_MEMBER_DISTANCE,
  getNodeDiameter,
  hubOrbitAspectY,
  hubOrbitRadius,
} from './physics-config.ts';

type SimNode = ForceSimNode & { data: GraphNode };
const ROOT_LEASH = 46;
/** Above this many nodes, page labels wait for hover or focus. */
const QUIET_LABELS = 28;

/** Constellation model from CampaignOS: centre pinned, folder hubs on a tilted ring, members orbiting their hub. */
function build(
  nodes: GraphNode[],
  previous: Map<string, { x: number; y: number }>,
  relations: { source: string; target: string }[] = [],
  /** Extra room between a hub and its members, for maps with few, long-named hubs. */
  room = 1,
) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const children = new Map<string, GraphNode[]>();
  for (const n of nodes)
    if (n.parentId) children.set(n.parentId, [...(children.get(n.parentId) ?? []), n]);
  const hubs = nodes.filter((n) => n.depth === 1 && (n.kind === 'folder' || n.kind === 'group'));
  const sim: SimNode[] = [];
  const made = new Map<string, SimNode>();
  const add = (n: GraphNode, extra: Partial<ForceSimNode>, seed: { x: number; y: number }) => {
    const isCentre = n.kind === 'root';
    const isHub = hubs.includes(n);
    const degree = (children.get(n.id)?.length ?? 0) + (n.parentId ? 1 : 0);
    const known = previous.get(n.id);
    const node: SimNode = {
      id: n.id,
      data: n,
      radius: getNodeDiameter(degree, isHub, isCentre) / 2,
      isHub,
      isCandidate: false,
      isCampaignCenter: isCentre,
      degree,
      orbitRadius: 0,
      orbitAspectY: 1,
      x: known?.x ?? seed.x,
      y: known?.y ?? seed.y,
      ...extra,
    };
    sim.push(node);
    made.set(n.id, node);
    return node;
  };
  const root = nodes.find((n) => n.kind === 'root')!;
  add(root, {}, { x: 0, y: 0 });
  const top = nodes.filter((n) => n.depth === 1);
  top.forEach((n, i) => {
    const angle = (i / Math.max(1, top.length)) * Math.PI * 2 - Math.PI / 2;
    if (hubs.includes(n)) {
      const orbitRadius = hubOrbitRadius(n.id);
      const orbitAspectY = hubOrbitAspectY(n.id);
      add(
        n,
        { orbitRadius, orbitAspectY },
        { x: Math.cos(angle) * orbitRadius, y: Math.sin(angle) * orbitRadius * orbitAspectY },
      );
    } else {
      // Loose files at the top level orbit the centre on its upper side, clear of its label.
      const loose = top.filter((x) => !hubs.includes(x));
      const hierarchyAngle = -Math.PI / 2 + (loose.indexOf(n) - (loose.length - 1) / 2) * 0.7;
      add(
        n,
        {
          hierarchyParentId: root.id,
          hierarchyRadius: 170,
          hierarchyAngle,
          hierarchyStrength: 0.5,
        },
        { x: Math.cos(hierarchyAngle) * 170, y: Math.sin(hierarchyAngle) * 170 },
      );
    }
  });
  const place = (parent: GraphNode) => {
    const kids = children.get(parent.id) ?? [];
    const p = made.get(parent.id)!;
    const outward = Math.atan2(p.y ?? 0, p.x ?? 0);
    kids.forEach((kid, i) => {
      if (made.has(kid.id)) return place(kid);
      const spread = kids.length === 1 ? 0 : (i / (kids.length - 1) - 0.5) * Math.PI * 1.25;
      const hierarchyAngle = outward + spread;
      const hierarchyRadius =
        STRUCTURAL_MEMBER_DISTANCE * room +
        p.radius +
        Math.floor(i / 9) * 46 +
        (kids.length > 5 ? (i % 2) * 34 : 0);
      add(
        kid,
        { hierarchyParentId: parent.id, hierarchyRadius, hierarchyAngle, hierarchyStrength: 0.34 },
        {
          x: (p.x ?? 0) + Math.cos(hierarchyAngle) * hierarchyRadius,
          y: (p.y ?? 0) + Math.sin(hierarchyAngle) * hierarchyRadius,
        },
      );
      place(kid);
    });
  };
  place(root);
  const links: ForceSimLink[] = sim
    .filter((n) => n.data.parentId && byId.has(n.data.parentId))
    .map((n) => ({ source: n.data.parentId!, target: n.id, structural: true }));
  for (const r of relations)
    if (made.has(r.source) && made.has(r.target))
      links.push({ source: r.source, target: r.target, structural: false });
  return { sim, links };
}

export function Graph({
  filter = noFilter,
  since = '',
  lit = [],
  selected = null,
  onSelect,
}: {
  filter?: GraphFilter;
  since?: string;
  /** Pages an answer drew on: these stay bright and the rest dim. */
  lit?: string[];
  selected?: string | null;
  onSelect: (resourceId: string | null) => void;
}) {
  const ws = useWorkspace();
  const { s, space, ui, setUi, user, resource } = ws;
  const host = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [focus, setFocus] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  /** The orbiting agent under the pointer, as `nodeId:agentId`: its orbit stops while you read it. */
  const [held, setHeld] = useState<string | null>(null);
  const [, setFrame] = useState(0);
  const simulation = useRef<Simulation<ForceSimNode, ForceSimLink> | null>(null);
  const places = useRef(new Map<string, { x: number; y: number }>());
  const drift = useRef(0);
  const dragging = useRef(false);
  const suppressClick = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!host.current) return;
    const observer = new ResizeObserver(([e]) =>
      setSize({ width: e.contentRect.width, height: e.contentRect.height }),
    );
    observer.observe(host.current);
    return () => observer.disconnect();
  }, []);

  const everything = ui.graphScope === 'everything' && s.spaces.length > 1;
  const filterKey = `${filter.kind}:${filter.mine}:${filter.recent}:${!!filter.archive}:${since}`;
  const structure =
    filterKey +
    s.resources
      .filter((r) => everything || r.spaceId === space.id)
      .map(
        (r) =>
          `${r.id}:${r.parentId}:${r.kind}:${r.title}:${r.visibility}:${!!r.archived}:${filter.recent || filter.mine ? r.updatedAt : ''}`,
      )
      .join('|');
  const mentions = everything
    ? ''
    : s.resources
        .filter((r) => r.spaceId === space.id && r.kind !== 'image')
        // A page's link name turns [[links]] to it into lines.
        .map((r) => `${r.body.length}:${r.name ?? ''}`)
        .join(',');
  // Rebuild only when the tree's shape changes, not on every keystroke or presence update.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const tree = useMemo(
    () => (everything ? overviewOf(s) : graphOf(s, space, filter, since)),
    [structure, space.id, space.name, everything],
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const relations = useMemo(() => (everything ? [] : relationsOf(s, space)), [structure, mentions]);
  const rootId = tree.nodes[0].id;
  useEffect(() => {
    setFocus(null);
    places.current.clear();
  }, [space.id, everything]);
  const graph = useMemo(
    () => build(tree.nodes, places.current, relations, everything ? 1.5 : 1),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tree, relations],
  );

  useEffect(() => {
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const sim = createCampaignOsSimulation(graph.sim, graph.links, DEFAULT_GRAPH_PHYSICS, drift);
    let last = performance.now();
    sim
      .alpha(0.9)
      // Gentle simmer forever: the ring drifts slowly instead of freezing into a static map.
      .alphaTarget(reduced ? 0 : IDLE_SIMMER_ALPHA)
      .on('tick', () => {
        const now = performance.now();
        if (!reduced && !dragging.current)
          drift.current += IDLE_DRIFT_RAD_PER_SEC * Math.min(0.1, (now - last) / 1000);
        last = now;
        enforceHierarchyOrbits(graph.sim);
        for (const n of graph.sim) places.current.set(n.id, { x: n.x ?? 0, y: n.y ?? 0 });
        setFrame((f) => (f + 1) % 1_000_000);
      })
      .restart();
    simulation.current = sim;
    return () => {
      sim.stop();
    };
  }, [graph]);

  // Fit the whole constellation in view. This frames the map; it is not a user zoom.
  const k = Math.min(
    1,
    (size.width / 2 - 70) / (HUB_ORBIT_MAX + 150),
    (size.height / 2 - 56) / (HUB_ORBIT_MAX * 0.8 + 150),
  );
  const scale = Math.max(0.32, k);
  const cx = size.width / 2;
  const cy = size.height / 2;
  const sx = (n: ForceSimNode) => cx + (n.x ?? 0) * scale;
  const sy = (n: ForceSimNode) => cy + (n.y ?? 0) * scale;

  const byId = new Map(graph.sim.map((n) => [n.id, n]));
  const within = (id: string, ancestor: string) => {
    for (let n = byId.get(id); n; n = n.data.parentId ? byId.get(n.data.parentId) : undefined)
      if (n.id === ancestor) return true;
    return false;
  };
  const level = (n: SimNode): 'focus' | 'near' | 'far' => {
    if (lit.length && !hover) return lit.includes(n.id) ? 'focus' : 'far';
    const target = hover ?? focus ?? selected;
    if (!target) return 'near';
    if (n.id === target) return 'focus';
    if (within(n.id, target) || within(target, n.id)) return 'near';
    return 'far';
  };

  const activate = (n: SimNode) => {
    if (n.data.kind === 'root') return setFocus(null);
    // In the everything view a space is a doorway: step into it.
    if (everything && n.data.spaceId) {
      setUi({ spaceId: n.data.spaceId, graphScope: 'space' });
      return onSelect(n.data.resourceId ?? null);
    }
    if (n.data.kind === 'folder' || n.data.kind === 'group') {
      onSelect(null);
      return setFocus((f) => (f === n.id ? null : n.id));
    }
    // Choosing a page keeps you in the graph: it is described at the side and can be opened beside.
    if (n.data.resourceId) onSelect(selected === n.data.resourceId ? null : n.data.resourceId);
  };

  const beginDrag = (e: React.PointerEvent, n: SimNode) => {
    if (e.button !== 0) return;
    const rect = host.current!.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY };
    const origin = { x: n.x ?? 0, y: n.y ?? 0 };
    let moved = false;
    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - start.x) / scale;
      const dy = (ev.clientY - start.y) / scale;
      if (!moved && Math.hypot(dx, dy) * scale < 4) return;
      moved = true;
      dragging.current = true;
      if (n.isCampaignCenter) {
        // The centre can be nudged, never carried off; it springs back on release.
        const pull = Math.hypot(dx, dy);
        const leash = ROOT_LEASH / scale;
        const f = pull > leash ? leash / pull : 1;
        n.fx = origin.x + dx * f;
        n.fy = origin.y + dy * f;
      } else {
        n.fx = (ev.clientX - rect.left - cx) / scale;
        n.fy = (ev.clientY - rect.top - cy) / scale;
      }
      simulation.current?.alphaTarget(DRAG_ALPHA_TARGET).restart();
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('blur', end);
      n.fx = null;
      n.fy = null;
      dragging.current = false;
      simulation.current?.alphaTarget(IDLE_SIMMER_ALPHA).alpha(0.5).restart();
      if (moved) suppressClick.current = n.id;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('blur', end);
  };

  const anchorFor = (resourceId: string | null) =>
    (resourceId && byId.get(resourceId)) || byId.get(rootId);
  // Work you asked for in the rail is shown there, not also circling here.
  const orbiters = orbitersOf(
    workOutsideRail(s),
    jobsOutsideRail(s),
    (id) => byId.has(id),
    rootId,
    everything ? null : space.id,
  );
  /** A node's disc radius on screen, as drawn below. */
  const discRadius = (n: SimNode) => Math.max(12, n.radius * 2 * Math.max(0.72, scale)) / 2;
  /** What an agent at work is doing, in a line: its request when you may read it, or where it is. */
  const doingOf = (o: { request: string | null; resourceId: string | null }) => {
    const page = resource(o.resourceId);
    if (o.request) return o.request.length > 90 ? `${o.request.slice(0, 88)}…` : o.request;
    return page ? `Working on ${page.title}` : 'Working in a chat';
  };
  const orbits = new Map<string, OrbitLayout>();
  for (const [nodeId, here] of orbiters) {
    const n = byId.get(nodeId);
    if (n) orbits.set(nodeId, orbitLayout(here.length, discRadius(n), scale));
  }
  const visitors = s.presence.filter(
    (p) => p.online && p.spaceId === space.id && p.resourceId && p.userId !== s.me.id,
  );
  const quiet = graph.sim.length > QUIET_LABELS;
  const glyph = (n: SimNode) => {
    const d = n.data;
    if (d.kind === 'root') return null;
    if (d.kind === 'folder' || d.kind === 'group') return <Folder size={18} />;
    if (d.role === 'orientation') return <Compass size={13} />;
    return <KindIcon kind={d.kind} size={12} />;
  };
  const privateCount = tree.nodes.filter((n) => n.private).length;

  return (
    <div
      className="graph"
      ref={host}
      onClick={(e) => {
        if (!(e.target as Element).closest('.graph-node')) {
          setFocus(null);
          onSelect(null);
        }
      }}
    >
      <svg width={size.width} height={size.height} aria-hidden="true">
        {graph.links.map((l) => {
          const a = l.source as SimNode;
          const b = l.target as SimNode;
          if (typeof a === 'string' || typeof b === 'string') return null;
          const far = level(a) === 'far' || level(b) === 'far';
          return (
            <line
              key={`${a.id}-${b.id}-${l.structural ? 's' : 'r'}`}
              x1={sx(a)}
              y1={sy(a)}
              x2={sx(b)}
              y2={sy(b)}
              className={`graph-link ${far ? 'far' : ''} ${b.data.private ? 'is-private' : ''} ${l.structural ? '' : 'relation'}`}
            />
          );
        })}
      </svg>
      {graph.sim.map((n) => {
        const d = n.data;
        const lv = level(n);
        const hub = n.isHub || n.isCampaignCenter;
        const labelled = hub || lv === 'focus' || (focus !== null && lv === 'near') || !quiet;
        const diameter = discRadius(n) * 2;
        const orbit = orbits.get(n.id);
        return (
          <button
            key={n.id}
            className={`graph-node kind-${d.kind} level-${lv} ${hub ? 'is-hub' : ''} ${d.private ? 'is-private' : ''} ${selected && selected === d.resourceId ? 'active' : ''} ${lit.includes(n.id) ? 'lit' : ''} ${orbit ? 'has-orbit' : ''}`}
            style={
              {
                left: sx(n),
                top: sy(n),
                '--d': `${diameter}px`,
                ...(orbit ? { '--orbit-gap': `${orbit.labelGap}px` } : {}),
              } as React.CSSProperties
            }
            aria-pressed={n.isHub ? focus === n.id : undefined}
            aria-label={`${d.label}${d.private ? ', only you' : ''}${n.isHub ? `, ${d.childCount} inside` : ''}`}
            onPointerDown={(e) => beginDrag(e, n)}
            onPointerEnter={() => !dragging.current && setHover(n.id)}
            onPointerLeave={() => setHover((h) => (h === n.id ? null : h))}
            onClick={() => {
              if (suppressClick.current === n.id) {
                suppressClick.current = null;
                return;
              }
              activate(n);
            }}
          >
            <span className="graph-disc">{glyph(n)}</span>
            {labelled && (
              <span className="graph-label">
                {d.private && <Lock size={10} aria-hidden="true" />}
                {d.label}
                {n.isHub && d.childCount > 0 && <small>{d.childCount}</small>}
              </span>
            )}
          </button>
        );
      })}
      {[...orbiters].map(([nodeId, here]) => {
        const n = byId.get(nodeId);
        const orbit = orbits.get(nodeId);
        if (!n || !orbit) return null;
        // Agents at work circle the node, spaced evenly on one track just outside its disc. A crowd
        // past the limit folds into a count that travels with them.
        const shown = here.slice(0, orbit.shown);
        const hidden = here.slice(orbit.shown);
        const right = sx(n) > size.width - 300;
        const peekAt = orbit.ring + orbit.plate / 2 + 10;
        const heldHere = shown.find((o) => held === `${nodeId}:${o.agentId}`);
        return (
          <span
            key={nodeId}
            className={`graph-orbit ${heldHere ? 'held' : ''}`}
            style={
              {
                left: sx(n),
                top: sy(n),
                '--ring': `${orbit.ring}px`,
                '--plate': `${orbit.plate}px`,
              } as React.CSSProperties
            }
          >
            <span className="graph-orbit-track" aria-hidden="true" />
            {/* The agents turn together as one ring, so their spacing holds as they come and go. */}
            <span className="graph-orbit-spin">
              {shown.map((o, i) => {
                const agent = user(o.agentId);
                if (!agent) return null;
                const key = `${nodeId}:${o.agentId}`;
                const mine = agent.role !== 'personal' || agent.ownerId === s.me.id;
                return (
                  <span
                    key={key}
                    className="graph-orbit-arm"
                    style={{ '--turn': i / orbit.slots } as React.CSSProperties}
                  >
                    <button
                      className="graph-orbiter"
                      aria-label={`${agentLabel(s, agent.id)}: ${doingOf(o)}${mine ? `. Chat with ${agent.name}` : ''}`}
                      onPointerEnter={() => setHeld(key)}
                      onPointerLeave={() => setHeld((h) => (h === key ? null : h))}
                      onFocus={() => setHeld(key)}
                      onBlur={() => setHeld((h) => (h === key ? null : h))}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (mine) void talkTo(ws, agent, e.metaKey || e.ctrlKey);
                        else ws.open({ type: 'who', id: agent.id }, true);
                      }}
                    >
                      <span className="graph-orbiter-upright">
                        <span className="graph-orbiter-face">
                          <Character agent={agent} size={orbit.mark} state="working" />
                        </span>
                      </span>
                    </button>
                  </span>
                );
              })}
              {hidden.length > 0 && (
                <span
                  className="graph-orbit-arm"
                  style={{ '--turn': orbit.shown / orbit.slots } as React.CSSProperties}
                >
                  <span
                    className="graph-orbiter graph-orbit-more"
                    role="img"
                    aria-label={`${hidden.length} more at work: ${hidden
                      .map((o) => agentLabel(s, o.agentId))
                      .join(', ')}`}
                    title={hidden.map((o) => agentLabel(s, o.agentId)).join(', ')}
                  >
                    <span className="graph-orbiter-upright">
                      <span className="graph-orbiter-face">+{orbit.more}</span>
                    </span>
                  </span>
                </span>
              )}
            </span>
            {heldHere &&
              (() => {
                const agent = user(heldHere.agentId);
                if (!agent) return null;
                const page = resource(heldHere.resourceId);
                const mine = agent.role !== 'personal' || agent.ownerId === s.me.id;
                return (
                  <span
                    className={`graph-peek graph-doing ${right ? 'to-left' : ''}`}
                    style={{ left: right ? -peekAt : peekAt, top: 0 }}
                    role="status"
                  >
                    <strong>{agentLabel(s, agent.id)}</strong>
                    <small>
                      {page && heldHere.request ? `Working on ${page.title}` : 'Working now'}
                    </small>
                    <p>{doingOf(heldHere)}</p>
                    {mine && <small>Click to open its chat</small>}
                  </span>
                );
              })()}
          </span>
        );
      })}
      {(() => {
        // A quick look at a page while the pointer rests on it: what it is and how it starts.
        const n = hover ? byId.get(hover) : undefined;
        const page = n?.data.resourceId ? resource(n.data.resourceId) : undefined;
        if (!n || !page || page.id === selected || dragging.current) return null;
        const right = sx(n) > size.width - 300;
        // Beside the node, or beside its agents' track when they are circling it.
        const orbit = orbits.get(n.id);
        const off = orbit ? orbit.ring + orbit.plate / 2 + 10 : discRadius(n) + 14;
        return (
          <div
            className={`graph-peek ${right ? 'to-left' : ''}`}
            style={{ left: sx(n) + (right ? -off : off), top: sy(n) }}
            aria-hidden="true"
          >
            <strong>{page.title}</strong>
            <small>
              {kindName[page.kind]} · {ago(page.updatedAt)}
            </small>
            <p>{excerpt(page, 160) || 'Empty so far.'}</p>
          </div>
        );
      })()}
      {visitors.map((p, i) => {
        const n = anchorFor(p.resourceId);
        const person = user(p.userId);
        if (!n || !person) return null;
        // People sit at the node's upper left, outside the track when agents are circling it.
        const orbit = orbits.get(n.id);
        const off = orbit ? (orbit.ring + orbit.plate / 2) * 0.72 : discRadius(n);
        return (
          <span
            key={p.userId}
            className="graph-actor"
            style={{ left: sx(n) - off - 22 - i * 12, top: sy(n) - off - 16 }}
            title={`${person.name} is here`}
          >
            <Avatar user={person} size={20} />
          </span>
        );
      })}
      {s.spaces.length > 1 && (
        <div className="graph-scope" role="group" aria-label="What the graph shows">
          <button aria-pressed={!everything} onClick={() => setUi({ graphScope: 'space' })}>
            {space.name}
          </button>
          <button aria-pressed={everything} onClick={() => setUi({ graphScope: 'everything' })}>
            Everything
          </button>
        </div>
      )}
      <p className="graph-legend">
        <span>
          <i className="legend-shared" />{' '}
          {everything ? 'Shared' : space.kind === 'project' ? `Shared with ${space.name}` : 'Yours'}
        </span>
        {(everything || space.kind === 'project') && (
          <span>
            <i className="legend-private" /> Only you
            {!everything && privateCount ? ` · ${privateCount}` : ''}
          </span>
        )}
        {relations.length > 0 && (
          <span>
            <i className="legend-relation" /> Mentions
          </span>
        )}
      </p>
    </div>
  );
}
