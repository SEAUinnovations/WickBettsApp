// "Bot world": a small interactive 3D island where the bots live and work,
// drawn live from the same data as the rest of the screen. Drag to orbit,
// +/− or scroll/pinch to zoom, the navigation ball to orbit and slide, tap anything to see what it is doing.
import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useClock } from './useClock';
import { PnlOverlay, type DashToday } from './PnlOverlay';
import { GoalOverlay } from './GoalOverlay';
import { RoamLegend } from './RoamLegend';
import { MarketBoard } from './MarketBoard';
import { BalancesPanel, useCapital } from '../BalancesPanel';
import { TradesDashboardCard } from '../TradesDashboardCard';
import { LivePricesStrip } from '../LivePricesStrip';
import { BreakingBanner, MailPanel, useMail } from './Mail';
import type { DeskNote } from './desk';
import { useActive } from '@/hooks/useActive';
import { isTpExit, popAccount, POP_MS, type Pop } from './champagne';
import { Image, PanResponder, Platform, Pressable, ScrollView, Text, View, type LayoutChangeEvent } from 'react-native';
import { NavBall } from './NavBall';
import { useRouter } from 'expo-router';
import Svg, { Circle, ClipPath, Defs, Ellipse, G, Image as SvgImage, Line, LinearGradient, Polygon, Rect, Stop, Text as SvgText } from 'react-native-svg';
import { tickerColor, tickerLogoUrl, watchlistBus } from '../TickerLogo';
import { Ionicons } from '@expo/vector-icons';
import { Card, Tag } from '@/components/WickUI';
import { useColors } from '@/hooks/useColors';
import { GREEN, s, type Api } from '../shared';
import { buildDrawList, focusOf, type Camera, type DrawItem, type Shape } from './engine';
import type { Board } from './heatmap';
import { NEIGHBORHOOD_CAMERA, NEIGHBORHOOD_TARGET, buildNeighborhood, neighborhoodStatic, skyAt, type BotPoses } from './neighborhood';
import { MODE_COLOR, buildScene, idleBots, type Info, type WorldData, type WorldOptions, type WorldProp, type WorldTrade, type WorldWatchlist } from './scene';

/** Scene height: taller on wide screens. */
const HEIGHT_FOR = (w: number) => (w >= 700 ? 620 : w >= 480 ? 540 : 480);
const FPS = Platform.OS === 'web' ? 30 : 15;

const ART = {
  'ashhead-2': require('@/assets/images/ashheads/ashhead-2.jpg'),
  'ashhead-7': require('@/assets/images/ashheads/ashhead-7.jpg'),
  'ashhead-p': require('@/assets/images/ashheads/ashhead-p.jpg'),
} as const;

/** `paused`: stop animating (e.g. scrolled off screen) so the rest of the screen stays responsive. */
/** `controls`: the bot control panel, opened from the power button (no separate card under the world). */
/** `newspaper`: market context + AI analyst, opened by tapping the paper on the platform; `edition` changes when a new brief is out. */
export function BotWorld({ data, api, paused: pausedProp, controls, controlTone, newspaper, edition, member = false }: {
  data: Omit<WorldData, 'trades'> | null; api: Api; paused?: boolean; controls?: React.ReactNode; controlTone?: 'on' | 'off' | 'idle';
  newspaper?: React.ReactNode; edition?: { id: string; headline: string } | null;
  /**
   * A member's Bot World: their own bots only (data.member), paper trading, the
   * town look only. Admin panels (balances, goals, P&L, options desk, prop firm,
   * force close, charts) are hidden and their endpoints never called; `api` is
   * the member adapter (components/members/memberWorld.ts).
   */
  member?: boolean;
}) {
  // Everything here (polling and the animation clock) stops while Bot World isn't on screen.
  const visible = useActive();
  const paused = !!pausedProp || !visible;
  const colors = useColors();
  const router = useRouter();
  const [open, setOpenState] = useState(true);
  // Remember minimized / open on this device, like the other sections.
  useEffect(() => {
    AsyncStorage.getItem('autotrade.section.botworld').then((v) => { if (v === '0' || v === '1') setOpenState(v === '1'); }).catch(() => undefined);
  }, []);
  const setOpen = (fn: (v: boolean) => boolean) =>
    setOpenState((v) => {
      const next = fn(v);
      void AsyncStorage.setItem('autotrade.section.botworld', next ? '1' : '0').catch(() => undefined);
      return next;
    });
  const [width, setWidth] = useState(340);
  const [trades, setTrades] = useState<WorldTrade[]>([]);
  const [recent, setRecent] = useState<WorldTrade[]>([]);
  const [armedClose, setArmedClose] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [closeMsg, setCloseMsg] = useState('');
  // Live stream on: positions come from memory, so refresh fast.
  const [streaming, setStreaming] = useState(false);
  const [today, setToday] = useState<DashToday | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showBoard, setShowBoard] = useState(false);
  /** Tickers whose logo failed to load (their badge shows letters instead). */
  const [logoOk, setLogoOk] = useState<Record<string, boolean>>({});
  const [showBalances, setShowBalances] = useState(false);
  // Every bot's trades and P&L in one panel (each bot's own panel shows only its trades).
  const [showTrades, setShowTrades] = useState(false);
  const [showControls, setShowControls] = useState(false);
  // The newspaper: rolled up until you open this edition; then it lies open.
  const [showNews, setShowNews] = useState(false);
  const [readEdition, setReadEdition] = useState<string | null>(null);
  const [reader, setReader] = useState<{ bot: string; start: number } | null>(null);
  const tNow = useRef(0);
  useEffect(() => {
    AsyncStorage.getItem('botworld.news.read').then((v) => setReadEdition(v)).catch(() => undefined);
  }, []);
  const markRead = () => {
    if (!edition) return;
    setReadEdition(edition.id);
    void AsyncStorage.setItem('botworld.news.read', edition.id).catch(() => undefined);
  };
  // The mail truck: top brief + every top story; breaking stories get a banner.
  const mail = useMail(!paused);
  const { cap } = useCapital(api, !member);
  const capTotal = cap?.rows.reduce((a, r) => a + (r.equityUsd ?? r.startUsd), 0) ?? 0;
  const capStart = cap?.rows.reduce((a, r) => a + r.startUsd, 0) ?? 0;
  // Two looks: the neighborhood (default: bots live where their P&L puts them) or the island.
  const [style, setStyleState] = useState<'town' | 'island'>('town');
  useEffect(() => {
    if (member) return; // members always see the town
    AsyncStorage.getItem('botworld.style').then((v) => { if (v === 'town' || v === 'island') setStyleState(v); }).catch(() => undefined);
  }, [member]);
  // pan: how far the view has been slid across the map from its usual center (x, z).
  // lift: how far the look-at point is raised (a tapped bot is looked at from its middle, not its feet).
  const camFor = (st: 'town' | 'island') => (st === 'town' ? { ...NEIGHBORHOOD_CAMERA, pan: [0, 0] as [number, number], lift: 0 } : { yaw: 0.35, pitch: 0.66, dist: 41, pan: [0, 0] as [number, number], lift: 0 });
  const cam = useRef<{ yaw: number; pitch: number; dist: number; pan: [number, number]; lift: number }>(camFor('town'));
  /**
   * Tapped a bot: the camera flies to it and follows it while it walks.
   * dist is the close-up distance (null once you zoom by hand); sliding the map lets go.
   */
  const focus = useRef<{ id: string; dist: number | null } | null>(null);
  /**
   * Focus (third person): the camera rides behind the chosen bot wherever it goes,
   * until Focus is turned off. Dragging looks around it (yawOff / pitch), zoom sets
   * how far back; sliding the map, Reset or switching to the island lets go.
   */
  const chase = useRef<{ id: string; yawOff: number; pitch: number; dist: number } | null>(null);
  const [chaseId, setChaseId] = useState<string | null>(null);
  const posesRef = useRef<BotPoses>({});
  const startChase = (id: string) => {
    chase.current = { id, yawOff: 0, pitch: 0.36, dist: 11 };
    focus.current = null;
    glide.current = 0;
    setChaseId(id);
  };
  const stopChase = () => {
    chase.current = null;
    setChaseId(null);
  };
  const shapesRef = useRef<Shape[]>([]);
  const baseRef = useRef<readonly [number, number, number]>([0, 0.6, 0]);
  /** Spin left over after letting go of the navigation ball (radians per second). */
  const glide = useRef(0);
  const setStyle = (st: 'town' | 'island') => {
    setStyleState(st);
    cam.current = camFor(st);
    focus.current = null;
    chase.current = null;
    setChaseId(null);
    void AsyncStorage.setItem('botworld.style', st).catch(() => undefined);
  };
  const lastTouch = useRef(0);
  const drag = useRef({ dx: 0, dy: 0 });
  const [, force] = useState(0);

  // Bots working together (desk bus): each new note flies between the bots once, when first seen.
  const deskSeen = useRef<Map<string, number>>(new Map());
  const deskNotes = useRef<DeskNote[]>([]);
  useEffect(() => {
    if (!open || paused || member) return;
    let stop = false;
    const load = async () => {
      try {
        const r = await api<{ notes: DeskNote[] }>('/autotrade/desk');
        if (stop) return;
        const now = Date.now();
        const first = deskSeen.current.size === 0;
        let lane = 0;
        for (const n of [...r.notes].reverse()) {
          const key = `${n.bot}|${n.accountId}|${n.kind}|${n.symbol}|${n.at}`;
          if (deskSeen.current.has(key)) continue;
          // On open, only the last two minutes animate; older notes are just marked seen.
          const fresh = !first || now - n.at < 120_000;
          deskSeen.current.set(key, fresh ? now + lane++ * 900 : 0);
        }
        deskNotes.current = r.notes.map((n) => ({ ...n, at: deskSeen.current.get(`${n.bot}|${n.accountId}|${n.kind}|${n.symbol}|${n.at}`) ?? 0 })).filter((n) => n.at > 0 && now - n.at < 30_000);
      } catch {
        // desk is optional
      }
    };
    void load();
    const h = setInterval(() => void load(), 5_000);
    return () => {
      stop = true;
      clearInterval(h);
    };
  }, [open, paused, member, api]);

  // Take profits: a newly closed trade that hit its target pops champagne at that bot.
  const tpSeen = useRef<Set<string> | null>(null);
  const pops = useRef<Pop[]>([]);
  useEffect(() => {
    const now = Date.now();
    const first = tpSeen.current === null;
    if (first) tpSeen.current = new Set();
    for (const tr of recent) {
      if (tpSeen.current!.has(tr.id)) continue;
      tpSeen.current!.add(tr.id);
      if (!isTpExit(tr.exitReason)) continue;
      // On open, only a TP from the last minute still pops.
      const closed = tr.closedAt ? Date.parse(tr.closedAt) : NaN;
      if (first && !(now - closed < 60_000)) continue;
      pops.current.push({ account: popAccount(tr, member), symbol: tr.symbol, pnlUsd: tr.pnlUsd, pnlPct: tr.pnlPct, at: now + pops.current.filter((p) => now - p.at < POP_MS).length * 1500 });
    }
    pops.current = pops.current.filter((p) => now - p.at < POP_MS + 10_000);
  }, [recent, member]);

  // Options desk (Robinhood): who's waiting for approval, what's open.
  const [options, setOptions] = useState<WorldOptions | null>(null);
  const loadOptions = useCallback(async () => {
    try {
      const r = await api<{
        connected: boolean; settings: { enabled: boolean; zeroDte: { enabled: boolean } };
        zeroDte: { gate: { ok: boolean; why: string } };
        lastRun: { note?: string } | null;
        readiness?: Record<'0dte' | 'day' | 'swing', { ready: boolean; checks: Array<{ ok: boolean }> }> | null;
        proposals: Array<{ id: string; action: 'open' | 'close'; status: string; createdAt: string; data: { contract?: string; maxLossUsd?: number; exitProposed?: boolean } }>;
      }>('/robinhood');
      const dayAgo = Date.now() - 16 * 3_600_000;
      const closedContracts = new Set(r.proposals.filter((p) => p.action === 'close' && p.status === 'placed').map((p) => p.data.contract));
      setOptions({
        connected: r.connected,
        enabled: r.settings.enabled,
        zeroDte: r.settings.zeroDte.enabled,
        gateOk: r.zeroDte.gate.ok,
        gateWhy: r.zeroDte.gate.why,
        pending: r.proposals.filter((p) => p.status === 'pending').map((p) => ({ id: p.id, action: p.action, contract: p.data.contract ?? '' })),
        open: r.proposals
          .filter((p) => p.action === 'open' && p.status === 'placed' && Date.parse(p.createdAt) > dayAgo && !closedContracts.has(p.data.contract))
          .map((p) => ({ id: p.id, contract: p.data.contract ?? '', maxLossUsd: p.data.maxLossUsd ?? null })),
        lastNote: r.lastRun?.note || null,
        locks: r.readiness
          ? (['0dte', 'day', 'swing'] as const).map((h) => {
              const x = r.readiness![h];
              return `${h === '0dte' ? '0DTE' : h === 'day' ? 'Day' : 'Swing'} ${x.ready ? 'UNLOCKED' : `locked ${x.checks.filter((c) => c.ok).length}/${x.checks.length}`}`;
            }).join(' · ')
          : null,
      });
    } catch {
      // keep the last good state
    }
  }, [api]);
  useEffect(() => {
    if (!open || paused || member) return;
    void loadOptions();
    const h = setInterval(() => void loadOptions(), 30_000);
    return () => clearInterval(h);
  }, [open, paused, loadOptions, member]);

  // The market board (S&P heatmap, indexes, watchlist groups) for the neighborhood billboards.
  const [board, setBoard] = useState<Board | null>(null);
  useEffect(() => {
    if (!open || paused || style !== 'town') return;
    let stop = false;
    const load = () => api<Board>('/autotrade/market-board').then((b) => { if (!stop) setBoard(b); }).catch(() => undefined);
    void load();
    const h = setInterval(load, 120_000);
    return () => { stop = true; clearInterval(h); };
  }, [api, open, paused, style]);

  // Prop firm accounts' rule status for the PROP FIRMS district (every minute while open).
  const [prop, setProp] = useState<WorldProp | null>(null);
  useEffect(() => {
    if (!open || paused || member) return;
    let stop = false;
    const load = async () => {
      try {
        const r = await api<{ accounts: Array<{ id: string; label: string; enabled?: boolean; environment: string; prop: null | { rules: { label: string; mll: { amount: number } }; status: { roomToMll: number; profit: number; goal: number; goalLabel: string; dayPnl: number; dayCap: number | null; lossBudget: number; stopForDay: string | null; goalReached: boolean; window: string }; open: unknown[] } }> }>('/autotrade/prop');
        if (stop) return;
        setProp({
          accounts: r.accounts.filter((a) => a.prop).map((a) => ({
            id: a.id, label: a.label, rules: a.prop!.rules.label, enabled: !!a.enabled, environment: a.environment, mllAmount: a.prop!.rules.mll.amount,
            roomToMll: a.prop!.status.roomToMll, profit: a.prop!.status.profit, goal: a.prop!.status.goal, goalLabel: a.prop!.status.goalLabel, dayPnl: a.prop!.status.dayPnl,
            dayCap: a.prop!.status.dayCap, lossBudget: a.prop!.status.lossBudget, stopForDay: a.prop!.status.stopForDay, goalReached: a.prop!.status.goalReached, window: a.prop!.status.window, open: a.prop!.open.length,
          })),
        });
      } catch {
        // keep the last good status
      }
    };
    void load();
    const h = setInterval(() => void load(), 60_000);
    return () => { stop = true; clearInterval(h); };
  }, [api, open, paused, member]);

  // The options bots' watchlist: logos around the options desk (refreshes when the picker saves).
  const [watch, setWatch] = useState<WorldWatchlist | null>(null);
  const loadWatch = useCallback(async () => {
    try {
      const r = await api<WorldWatchlist>('/options-lab/watchlist');
      setWatch({ tickers: r.tickers, trading: r.trading, open: r.open });
    } catch {
      // keep the last good list
    }
  }, [api]);
  // Check each logo once; a ticker without one shows its letters on a colored badge.
  useEffect(() => {
    for (const tk of ['SPX', ...(watch?.tickers ?? [])]) {
      if (logoOk[tk] !== undefined) continue;
      setLogoOk((m) => ({ ...m, [tk]: true }));
      Image.prefetch(tickerLogoUrl(tk)).then((ok) => { if (!ok) setLogoOk((m) => ({ ...m, [tk]: false })); }).catch(() => setLogoOk((m) => ({ ...m, [tk]: false })));
    }
  }, [watch, logoOk]);
  useEffect(() => {
    if (!open || paused || member) return;
    void loadWatch();
    const h = setInterval(() => void loadWatch(), 60_000);
    const off = watchlistBus.on(() => void loadWatch());
    return () => {
      clearInterval(h);
      off();
    };
  }, [open, paused, loadWatch, member]);

  // Which side the world shows: DEMO or LIVE. Opens on the side the Futures bot trades (LIVE once a
  // live account is on) and can be switched, so a demo bot still trading while Futures is LIVE shows up.
  // Without this the server picked the Futures mode and demo trades never appeared here.
  const [viewPick, setViewPick] = useState<'demo' | 'live' | null>(null);
  const view: 'demo' | 'live' = member ? data?.mode ?? 'demo' : viewPick ?? data?.mode ?? 'demo';
  const pickView = (v: 'demo' | 'live') => {
    if (v === view) return;
    setTrades([]);
    setRecent([]);
    setViewPick(v);
  };

  // Live trades for the orbs and coins.
  const loadTrades = useCallback(async () => {
    try {
      const r = await api<{ rows: WorldTrade[]; recent?: WorldTrade[]; today?: DashToday; streaming?: boolean }>(member ? '/trades?filter=all' : `/trades?filter=all&view=${view}`);
      setStreaming(r.streaming === true);
      setTrades(r.rows);
      setRecent(r.recent ?? []);
      if (r.today) setToday(r.today);
    } catch {
      // keep the last good set
    }
  }, [api, member, view]);
  // In a trade: keep the positions coming at the fastest pace, on screen or not.
  const inTrade = trades.some((tr) => !tr.closed);
  useEffect(() => {
    if (!open || (paused && !inTrade)) return;
    void loadTrades();
    const id = setInterval(() => void loadTrades(), streaming || inTrade ? 3_000 : 15_000);
    return () => clearInterval(id);
  }, [open, paused, inTrade, loadTrades, streaming]);

  /** Send an idle bot over to pick the paper up and read it (no one if everyone is busy). */
  const sendReader = useCallback((prefer?: string) => {
    if (!data) return;
    const free = idleBots({ mode: view, accounts: data.accounts, crypto: data.crypto, options: options ?? null, member: data.member ?? null });
    if (!free.length) return;
    const bot = prefer && free.includes(prefer) ? prefer : free[Math.floor(Math.random() * free.length)]!;
    setReader({ bot, start: tNow.current });
  }, [data, options, view]);
  // Idle bots wander over to read the paper now and then (more often when there's a new edition).
  useEffect(() => {
    if (!open || paused) return;
    const h = setInterval(() => {
      const busy = reader && tNow.current - reader.start < 26;
      const fresh = !!edition && edition.id !== readEdition;
      if (!busy && Math.random() < (fresh ? 0.5 : 0.2)) sendReader();
    }, 15_000);
    return () => clearInterval(h);
  }, [open, paused, reader, edition, readEdition, sendReader]);

  // Clock + gentle auto-orbit when nobody is touching it. Pauses off screen,
  // with the keyboard up, or in the background (see useClock).
  const t = useClock({
    fps: FPS,
    paused: !open || paused,
    onTick: (dt) => {
      // A flick of the navigation ball keeps turning for a moment.
      if (Math.abs(glide.current) > 0.01) {
        cam.current.yaw += glide.current * dt;
        glide.current *= Math.exp(-dt * 3);
        lastTouch.current = Date.now();
      }
      // A slow drift only after a long rest, so it never fights you while you look around.
      else if (!focus.current && !chase.current && Date.now() - lastTouch.current > 20_000) cam.current.yaw += dt * 0.08;
      // Focus: sit behind the bot, at its head height, and turn with it (eased so a dance doesn't shake the view).
      const ch = chase.current;
      const pose = ch ? posesRef.current[ch.id] : undefined;
      if (ch && pose) {
        const c = cam.current;
        const b = baseRef.current;
        const k = 1 - Math.exp(-dt * 4);
        c.pan = [c.pan[0] + (pose.at[0] - b[0] - c.pan[0]) * k, c.pan[1] + (pose.at[2] - b[2] - c.pan[1]) * k];
        c.lift += (pose.at[1] + 1.0 - b[1] - c.lift) * k;
        // A bot faces away from a camera whose yaw is its own minus π.
        const want = pose.yaw - Math.PI + ch.yawOff;
        const dy = ((((want - c.yaw + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;
        c.yaw += dy * (1 - Math.exp(-dt * 2));
        c.pitch += (ch.pitch - c.pitch) * k;
        c.dist += (ch.dist - c.dist) * k;
        return;
      }
      // Fly to the tapped bot and keep it in view while it walks (eased, about half a second).
      const f = focus.current;
      if (f) {
        const at = focusOf(shapesRef.current, f.id);
        if (at) {
          const b = baseRef.current;
          const lim = styleRef.current === 'town' ? 30 : 14;
          const want: [number, number] = [Math.max(-lim, Math.min(lim, at.c[0] - b[0])), Math.max(-lim, Math.min(lim, at.c[2] - b[2]))];
          const k = 1 - Math.exp(-dt * 5);
          const c = cam.current;
          c.pan = [c.pan[0] + (want[0] - c.pan[0]) * k, c.pan[1] + (want[1] - c.pan[1]) * k];
          c.lift += (Math.max(0, Math.min(4, at.c[1] - b[1])) - c.lift) * k;
          if (f.dist !== null) {
            c.dist += (f.dist - c.dist) * k;
            if (Math.abs(f.dist - c.dist) < 0.05) c.dist = f.dist;
          }
        }
      } else if (cam.current.lift > 0.01) cam.current.lift *= Math.exp(-dt * 4);
    },
  });

  // ── Moving the camera: orbit, slide across the map, zoom ─────────────────
  const styleRef = useRef(style);
  styleRef.current = style;
  const orbitBy = useCallback((dYaw: number, dPitch: number) => {
    lastTouch.current = Date.now();
    glide.current = 0;
    if (chase.current) {
      // Looking around the followed bot: the camera keeps riding with it.
      chase.current.yawOff += dYaw;
      chase.current.pitch = Math.max(0.08, Math.min(1.2, chase.current.pitch + dPitch));
      force((n) => n + 1);
      return;
    }
    cam.current.yaw += dYaw;
    cam.current.pitch = Math.max(0.18, Math.min(1.25, cam.current.pitch + dPitch));
    force((n) => n + 1);
  }, []);
  /** Slide in screen directions: x right, y forward (into the screen), in world units. */
  const slideBy = useCallback((x: number, y: number) => {
    lastTouch.current = Date.now();
    focus.current = null;
    if (chase.current) {
      chase.current = null;
      setChaseId(null);
    }
    const { yaw, pan: p } = cam.current;
    const right: [number, number] = [Math.cos(yaw), -Math.sin(yaw)];
    const fwd: [number, number] = [Math.sin(yaw), Math.cos(yaw)];
    const lim = styleRef.current === 'town' ? 30 : 14;
    cam.current.pan = [
      Math.max(-lim, Math.min(lim, p[0] + right[0] * x + fwd[0] * y)),
      Math.max(-lim, Math.min(lim, p[1] + right[1] * x + fwd[1] * y)),
    ];
    force((n) => n + 1);
  }, []);
  const zoomBy = useCallback((k: number) => {
    lastTouch.current = Date.now();
    if (chase.current) {
      chase.current.dist = Math.max(5, Math.min(40, chase.current.dist * k));
      force((n) => n + 1);
      return;
    }
    if (focus.current) focus.current.dist = null;
    cam.current.dist = Math.max(14, Math.min(115, cam.current.dist * k));
    force((n) => n + 1);
  }, []);
  /** One arrow step on the navigation ball: a slice of the view's width, bigger when zoomed out. */
  const panStep = useCallback((sx: number, sy: number) => slideBy(sx * cam.current.dist * 0.03, sy * cam.current.dist * 0.03), [slideBy]);

  // On the world itself: one finger orbits; two fingers slide (move together) and zoom (pinch).
  const pinch = useRef<{ d: number; mx: number; my: number } | null>(null);
  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (e, g) => e.nativeEvent.touches.length > 1 || Math.abs(g.dx) + Math.abs(g.dy) > 4,
        onPanResponderGrant: () => {
          lastTouch.current = Date.now();
          glide.current = 0;
          drag.current = { dx: 0, dy: 0 };
          pinch.current = null;
        },
        onPanResponderMove: (e, g) => {
          lastTouch.current = Date.now();
          const ts = e.nativeEvent.touches;
          if (ts.length >= 2) {
            const [a, b] = [ts[0]!, ts[1]!];
            const d = Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
            const mx = (a.pageX + b.pageX) / 2;
            const my = (a.pageY + b.pageY) / 2;
            const prev = pinch.current;
            pinch.current = { d, mx, my };
            if (prev && prev.d > 0 && d > 0) {
              zoomBy(prev.d / d);
              // World units per pixel at the target, so the map follows the fingers.
              const k = cam.current.dist / Math.max(200, Math.min(width, 620) * 1.25);
              slideBy(-(mx - prev.mx) * k, (my - prev.my) * k / Math.max(0.3, Math.sin(cam.current.pitch)));
            }
            drag.current = { dx: g.dx, dy: g.dy };
            return;
          }
          pinch.current = null;
          const ddx = g.dx - drag.current.dx;
          const ddy = g.dy - drag.current.dy;
          drag.current = { dx: g.dx, dy: g.dy };
          orbitBy(-ddx * 0.01, ddy * 0.006);
        },
        onPanResponderRelease: () => {
          pinch.current = null;
        },
        onPanResponderTerminationRequest: () => false,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [width],
  );

  // Mouse wheel / trackpad scroll over the world zooms instead of scrolling the page (web).
  const worldRef = useRef<View | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el = worldRef.current as unknown as HTMLElement | null;
    if (!el?.addEventListener) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      // Shift + scroll (or a sideways trackpad swipe) slides; plain scroll zooms.
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const k = cam.current.dist * 0.0025;
        slideBy((e.shiftKey ? e.deltaY : e.deltaX) * k, 0);
        return;
      }
      zoomBy(Math.exp(Math.max(-0.4, Math.min(0.4, e.deltaY * 0.0015))));
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, [open, slideBy, zoomBy]);

  tNow.current = t;
  const news = {
    unread: (!!edition && edition.id !== readEdition) || mail.unread,
    breaking: mail.breaking,
    headline: mail.freshBreaking[0]?.headline ?? mail.mail?.stories[0]?.headline ?? edition?.headline ?? '',
    reader,
  };
  const capital = cap?.rows.map((r) => ({ key: r.key, pnlPct: r.pnlPct, pnlUsd: r.pnlUsd })) ?? null;
  const world = data ? { ...data, mode: view, trades, recent, options, news, watchlist: watch, prop, capital, board, desk: deskNotes.current, pops: pops.current } : null;
  const town = style === 'town';
  // Time of day from this device's clock: sky, sun / moon, lights.
  const sky = skyAt(new Date());
  const night = town ? Math.round(sky.night * 20) / 20 : 0;
  const scene = world ? (town ? buildNeighborhood(world, t, selected, night) : buildScene(world, t, cam.current.yaw)) : null;
  const HEIGHT = HEIGHT_FOR(width);
  const base = style === 'town' ? NEIGHBORHOOD_TARGET : ([0, 0.6, 0] as const);
  baseRef.current = base;
  shapesRef.current = scene?.shapes ?? [];
  posesRef.current = scene && 'poses' in scene ? (scene.poses as BotPoses) : {};
  // A followed bot that's gone (removed, or the island view): let go.
  if (chaseId && scene && !posesRef.current[chaseId]) queueMicrotask(stopChase);
  const camera: Camera = { yaw: cam.current.yaw, pitch: cam.current.pitch, dist: cam.current.dist, cx: width / 2, cy: HEIGHT * 0.5, f: Math.min(width, 620) * 1.25, target: [base[0] + cam.current.pan[0], base[1] + cam.current.lift, base[2] + cam.current.pan[1]] };
  const items = scene ? buildDrawList(scene.shapes, camera, { color: town ? sky.fog : '#070B14', near: cam.current.dist - 8, far: cam.current.dist + (town ? 34 : 24) }, night) : [];
  const info: Info | null = selected && scene ? scene.info[selected] ?? null : null;

  const mode = view;
  const glow = MODE_COLOR[mode];
  const select = (id?: string) => {
    lastTouch.current = Date.now();
    if (id === 'board') {
      // Billboards: open the full market board.
      setShowBoard(true);
      setShowNews(false);
      setShowBalances(false); setShowTrades(false);
      setShowControls(false);
      setSelected(null);
      return;
    }
    if (id === 'news') {
      // Open the paper; a free bot comes over to read along.
      setShowNews(true);
      setShowBoard(false);
      setShowBalances(false); setShowTrades(false);
      setShowControls(false);
      setSelected(null);
      markRead();
      mail.markRead();
      if (!reader || tNow.current - reader.start > 26) sendReader();
      return;
    }
    if (!id) return;
    if (selected === id) {
      // Tapping the same bot again lets it go (the camera stays where it is).
      setSelected(null);
      focus.current = null;
      return;
    }
    setSelected(id);
    // Fly in: close enough that the bot fills a good part of the view.
    const at = focusOf(shapesRef.current, id);
    if (at) {
      glide.current = 0;
      focus.current = { id, dist: Math.max(14, Math.min(36, at.size * 3.4)) };
    }
  };
  // One SVG element per draw item (used for the still town and for what moves).
  const drawItem = (it: DrawItem, i: number | string): React.ReactNode => {
              const hot = 'id' in it && it.id !== undefined && it.id === selected;
              if (it.kind === 'poly') {
                return (
                  <Polygon key={i} points={it.points} fill={it.fill} opacity={it.opacity} stroke={hot ? '#ffffff' : it.layer < 0.05 ? it.fill : 'rgba(0,0,0,0.25)'} strokeWidth={hot ? 1.2 : it.layer < 0.05 ? 0.6 : 0.4}
                    onPress={it.id ? () => select(it.id) : undefined} />
                );
              }
              if (it.kind === 'circle') {
                return (
                  <React.Fragment key={i}>
                    {it.glow > 0 ? <Circle cx={it.x} cy={it.y} r={it.r * 2.4} fill={it.fill} opacity={0.12 * it.glow} /> : null}
                    <Circle cx={it.x} cy={it.y} r={it.r} fill={it.fill} opacity={it.opacity} stroke={hot ? '#ffffff' : undefined} strokeWidth={hot ? 1.5 : 0} onPress={it.id ? () => select(it.id) : undefined} />
                    {it.r > 3 && it.opacity === 1 ? <Circle cx={it.x - it.r * 0.3} cy={it.y - it.r * 0.35} r={it.r * 0.28} fill="#ffffff" opacity={0.35} /> : null}
                  </React.Fragment>
                );
              }
              if (it.kind === 'icon') {
                // Ticker logo badge: white disc, logo clipped to it, letters underneath in case the logo is missing.
                const cid = `wl${i}`;
                return (
                  <G key={i} onPress={it.id ? () => select(it.id) : undefined}>
                    {it.glow > 0 ? <Circle cx={it.x} cy={it.y} r={it.r * 1.9} fill={it.ring} opacity={0.18 + 0.1 * Math.sin(t * 4)} /> : null}
                    <Circle cx={it.x} cy={it.y} r={it.r + 2} fill={it.ring} />
                    <Circle cx={it.x} cy={it.y} r={it.r} fill={tickerColor(it.ticker)} />
                    <SvgText x={it.x} y={it.y + it.r * 0.3} fill="#ffffff" fontSize={Math.max(6, it.r * (it.ticker.length > 3 ? 0.55 : 0.75))} fontWeight="700" textAnchor="middle">{it.ticker.slice(0, 4)}</SvgText>
                    <Defs>
                      <ClipPath id={cid}>
                        <Circle cx={it.x} cy={it.y} r={it.r} />
                      </ClipPath>
                    </Defs>
                    <Circle cx={it.x} cy={it.y} r={it.r} fill="#ffffff" opacity={logoOk[it.ticker] === false ? 0 : 1} />
                    {logoOk[it.ticker] === false ? null : (
                      <SvgImage
                        href={{ uri: tickerLogoUrl(it.ticker) }}
                        x={it.x - it.r * 0.8}
                        y={it.y - it.r * 0.8}
                        width={it.r * 1.6}
                        height={it.r * 1.6}
                        preserveAspectRatio="xMidYMid meet"
                        clipPath={`url(#${cid})`}
                      />
                    )}
                    {hot ? <Circle cx={it.x} cy={it.y} r={it.r + 3.5} fill="none" stroke="#ffffff" strokeWidth={1.5} /> : null}
                  </G>
                );
              }
              if (it.kind === 'line') {
                return <Line key={i} x1={it.x1} y1={it.y1} x2={it.x2} y2={it.y2} stroke={it.stroke} strokeWidth={Math.max(0.6, it.width)} opacity={it.opacity} />;
              }
              const fw = it.font ? (it.weight ?? 'normal') : '700';
              return (
                <React.Fragment key={i}>
                  {/* Outline first (a stroked copy), then the fill on top. */}
                  {it.outline ? (
                    <SvgText x={it.x} y={it.y} fill={it.outline} fontSize={it.size} fontFamily={it.font} fontWeight={fw} letterSpacing={it.letterSpacing}
                      stroke={it.outline} strokeWidth={Math.max(1.5, it.size * 0.18)} strokeLinejoin="round" textAnchor="middle">
                      {it.text}
                    </SvgText>
                  ) : null}
                  <SvgText x={it.x} y={it.y} fill={it.fill} fontSize={it.size} fontFamily={it.font} fontWeight={fw} letterSpacing={it.letterSpacing}
                    textAnchor="middle" onPress={it.id ? () => select(it.id) : undefined}>
                    {it.text}
                  </SvgText>
                </React.Fragment>
              );
  };
  // The still town: buildings, streets, billboards. Rebuilt only when the camera, size or market board changes.
  const fog = { color: town ? sky.fog : '#070B14', near: cam.current.dist - 8, far: cam.current.dist + (town ? 34 : 24) };
  const camKey = `${cam.current.yaw.toFixed(3)}|${cam.current.pitch.toFixed(3)}|${cam.current.dist.toFixed(2)}|${cam.current.pan[0].toFixed(2)},${cam.current.pan[1].toFixed(2)}|${width}`;
  const staticShapes = useMemo(() => (town ? neighborhoodStatic(board, sky.level) : []), [town, board, sky.level]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const staticItems = useMemo(() => (town ? buildDrawList(staticShapes, camera, fog, night) : []), [staticShapes, camKey, town, night, fog.color]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const staticEls = useMemo(() => staticItems.map((it, i) => drawItem(it, `s${i}`)), [staticItems, selected === 'board']);

  const zoom = zoomBy;
  const resetView = () => {
    cam.current = camFor(style);
    focus.current = null;
    chase.current = null;
    setChaseId(null);
    glide.current = 0;
    lastTouch.current = Date.now();
    setSelected(null);
    force((n) => n + 1);
  };

  return (
    <Card style={{ marginBottom: 14, padding: 0, overflow: 'hidden', borderColor: glow, borderWidth: 1 }}>
      <Pressable onPress={() => setOpen((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 14, paddingBottom: open ? 6 : 14 }}>
        <View>
          <Text style={[s.cardTitle, { color: colors.foreground, marginBottom: 0 }]}>Bot world</Text>
          <Text style={[s.small, { color: colors.mutedForeground }]}>Drag or use the ball to orbit · scroll or pinch to zoom · arrows slide · tap anything</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          {member ? (
            <Tag tone="green">PAPER</Tag>
          ) : (
            (['demo', 'live'] as const).map((v) => {
              const on = view === v;
              const tint = MODE_COLOR[v];
              const trading = data?.mode === v;
              return (
                <Pressable key={v} onPress={() => pickView(v)} accessibilityRole="radio" accessibilityState={{ selected: on }} hitSlop={4}
                  accessibilityLabel={`Show ${v === 'live' ? 'LIVE' : 'DEMO'} trades${trading ? ' (trading now)' : ''}`}
                  style={{ paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: on ? tint : colors.border, backgroundColor: on ? `${tint}22` : 'transparent' }}>
                  <Text style={{ color: on ? tint : colors.mutedForeground, fontSize: 11, fontFamily: 'Inter_700Bold' }}>
                    {trading ? '● ' : ''}{v === 'live' ? 'LIVE' : 'DEMO'}
                  </Text>
                </Pressable>
              );
            })
          )}
          <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={colors.mutedForeground} />
        </View>
      </Pressable>

      {open ? (
        <>
        <View onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)} style={{ height: HEIGHT, overflow: 'hidden' }}>
          {/* Drag layer: only the scene. Panels and buttons sit beside it, so a tap with a little finger movement isn't taken over by orbiting. */}
          <View ref={worldRef} {...pan.panHandlers} style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0 }}>
          <Svg width={width} height={HEIGHT}>
            <Defs>
              <LinearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
                {(town
                  ? sky.stops
                  : [['0', mode === 'live' ? '#2A0A06' : '#04161A'], ['0.65', '#070B14'], ['1', mode === 'live' ? '#1A0705' : '#061210']]
                ).map(([o, c]) => <Stop key={o} offset={o} stopColor={c} />)}
              </LinearGradient>
            </Defs>
            <Rect x={0} y={0} width={width} height={HEIGHT} fill="url(#sky)" onPress={() => { setSelected(null); focus.current = null; }} />
            {town ? (
              <>
                {sky.sun ? (
                  <>
                    <Circle cx={width * sky.sun.x} cy={HEIGHT * sky.sun.y} r={48} fill={sky.elev < 8 ? '#FFB36B' : '#FFF3C4'} opacity={0.35} />
                    <Circle cx={width * sky.sun.x} cy={HEIGHT * sky.sun.y} r={20} fill={sky.elev < 8 ? '#FFD08A' : '#FFF8DC'} opacity={0.95} />
                  </>
                ) : null}
                {sky.moon ? (
                  <>
                    <Circle cx={width * sky.moon.x} cy={HEIGHT * sky.moon.y} r={26} fill="#E6ECFF" opacity={0.18 * sky.night} />
                    <Circle cx={width * sky.moon.x} cy={HEIGHT * sky.moon.y} r={13} fill="#F1F4FF" opacity={sky.night} />
                    <Circle cx={width * sky.moon.x + 5} cy={HEIGHT * sky.moon.y - 3} r={11} fill={sky.stops[0]![1]} opacity={sky.night * 0.9} />
                  </>
                ) : null}
                {sky.night > 0.3 ? STARS.map(([x, y, r], i) => (
                  <Circle key={`ns${i}`} cx={x * width} cy={y * HEIGHT * 0.45} r={r} fill="#ffffff" opacity={(0.3 + 0.3 * Math.sin(t * 1.5 + i)) * sky.night} />
                )) : null}
                {CLOUDS.map(([x, y, w], i) => (
                  <G key={`c${i}`} opacity={0.8 * (1 - sky.night * 0.75)}>
                    <Ellipse cx={((x + t * 0.004 * (i + 1)) % 1.2 - 0.1) * width} cy={y * HEIGHT} rx={w * width} ry={w * width * 0.32} fill="#FFFFFF" />
                    <Ellipse cx={((x + t * 0.004 * (i + 1)) % 1.2 - 0.1) * width + w * width * 0.45} cy={y * HEIGHT - w * width * 0.12} rx={w * width * 0.6} ry={w * width * 0.3} fill="#FFFFFF" />
                  </G>
                ))}
              </>
            ) : null}
            {/* stars */}
            {(town ? [] : STARS).map(([x, y, r], i) => (
              <Circle key={`s${i}`} cx={x * width} cy={y * HEIGHT * 0.5} r={r} fill="#ffffff" opacity={0.25 + 0.25 * Math.sin(t * 1.5 + i)} />
            ))}
            {/* The still town (cached while the camera rests), then everything that moves. */}
            {town ? staticEls : null}
            {items.map((it, i) => drawItem(it, i))}
          </Svg>

          </View>
          {/* Panels stack top-left; collapsed by default on phones. */}
          <View style={{ position: 'absolute', left: 10, top: 10, bottom: 10, gap: 8, maxWidth: width - 70 }} pointerEvents="box-none">
            {member ? null : <PnlOverlay api={api} rows={trades} today={today} mode={view} defaultOpen={width >= 560} maxWidth={Math.min(236, width - 70)} maxHeight={Math.round(HEIGHT * 0.55)} />}
            {member ? null : <GoalOverlay api={api} hidden={!!info} maxWidth={Math.min(268, width - 70)} prefer={view} />}
            {town && !info ? <RoamLegend maxWidth={Math.min(268, width - 70)} defaultOpen={width >= 560} /> : null}
            {!member && cap?.rows.length && !info ? (
              <Pressable onPress={() => setShowBalances(true)} style={{ alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 999, backgroundColor: 'rgba(7,11,20,0.85)', borderWidth: 1, borderColor: '#334155' }}>
                <Ionicons name="wallet-outline" size={13} color="#E2E8F0" />
                <Text style={{ color: '#E2E8F0', fontSize: 11, fontFamily: 'Inter_700Bold' }}>${capTotal.toLocaleString('en-US', { maximumFractionDigits: 0 })}</Text>
                <Text style={{ color: capTotal >= capStart ? GREEN : '#F87171', fontSize: 11 }}>{capTotal >= capStart ? '+' : '−'}${Math.abs(capTotal - capStart).toFixed(0)}</Text>
                <Text style={{ color: '#94A3B8', fontSize: 10 }}>{cap.rows.length} bots</Text>
              </Pressable>
            ) : null}
          </View>

          <View style={{ position: 'absolute', right: 10, top: 10, gap: 6 }}>
            {controls ? (
              <Pressable onPress={() => { setShowControls((v) => !v); setShowBalances(false); setShowBoard(false); }} accessibilityLabel="Bot controls"
                style={{ width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(7,11,20,0.85)', borderWidth: 2, borderColor: controlTone === 'on' ? GREEN : controlTone === 'off' ? '#F87171' : '#475569' }}>
                <Ionicons name="power" size={16} color={controlTone === 'on' ? GREEN : controlTone === 'off' ? '#F87171' : '#E2E8F0'} />
              </Pressable>
            ) : null}
            {member ? null : <RoundBtn icon="wallet-outline" onPress={() => { setShowBalances((v) => !v); setShowTrades(false); setShowBoard(false); setShowControls(false); }} />}
            {member ? null : <RoundBtn icon="list-outline" onPress={() => { setShowTrades((v) => !v); setShowBalances(false); setShowBoard(false); setShowControls(false); }} />}
            <RoundBtn icon="grid-outline" onPress={() => { setShowBoard((v) => !v); setShowBalances(false); setShowControls(false); }} />
            <RoundBtn icon="add" onPress={() => zoom(0.85)} />
            <RoundBtn icon="remove" onPress={() => zoom(1.18)} />
            {member ? null : <RoundBtn icon={town ? 'planet-outline' : 'home-outline'} onPress={() => { setStyle(town ? 'island' : 'town'); setSelected(null); }} />}
            <RoundBtn icon="refresh" onPress={resetView} />
          </View>

          {/* Navigation ball: drag to orbit, arrows to slide, scroll to zoom, center to reset. Out of the way while a card is open. */}
          {!info && !showNews && !showBoard && !showBalances && !showControls && !showTrades ? (
            <View style={{ position: 'absolute', right: 10, bottom: 10 }}>
              <NavBall yaw={cam.current.yaw} pitch={cam.current.pitch} onOrbit={orbitBy} onOrbitEnd={(v) => { glide.current = Math.max(-4, Math.min(4, v)); }} onPan={panStep} onZoom={zoomBy} onReset={resetView} />
            </View>
          ) : null}

          {showNews ? <MailPanel mail={mail.mail} locked={mail.locked} extra={newspaper} onClose={() => setShowNews(false)} /> : null}
          {!showNews && !showBoard && !showBalances && !showControls && !showTrades && mail.freshBreaking[0] ? (
            <BreakingBanner
              story={mail.freshBreaking[0]}
              onOpen={() => { mail.dismissBreaking(mail.freshBreaking[0]!.id); setShowNews(true); setSelected(null); mail.markRead(); }}
              onDismiss={() => mail.dismissBreaking(mail.freshBreaking[0]!.id)}
            />
          ) : null}
          {showControls && controls ? (
            <ScrollView style={{ position: 'absolute', left: 8, right: 56, top: 8, bottom: 8, borderRadius: 14, backgroundColor: 'rgba(7,11,20,0.94)' }} contentContainerStyle={{ padding: 6 }}>
              <Pressable onPress={() => setShowControls(false)} style={{ alignSelf: 'flex-end', padding: 4 }} hitSlop={8}>
                <Ionicons name="close" size={18} color="#94A3B8" />
              </Pressable>
              {controls}
            </ScrollView>
          ) : null}
          {showBalances && !member ? (
            <ScrollView style={{ position: 'absolute', left: 8, right: 56, top: 8, bottom: 8 }} contentContainerStyle={{ paddingBottom: 8 }}>
              <BalancesPanel api={api} onClose={() => setShowBalances(false)} />
            </ScrollView>
          ) : null}
          {showTrades && !member ? (
            <ScrollView style={{ position: 'absolute', left: 8, right: 56, top: 8, bottom: 8, borderRadius: 14, backgroundColor: 'rgba(7,11,20,0.94)' }} contentContainerStyle={{ padding: 6 }}>
              <Pressable onPress={() => setShowTrades(false)} style={{ alignSelf: 'flex-end', padding: 4 }} hitSlop={8} accessibilityLabel="Close trades">
                <Ionicons name="close" size={18} color="#94A3B8" />
              </Pressable>
              <LivePricesStrip api={api} />
              <TradesDashboardCard api={api} view={view} active={data?.mode === 'live' ? 'live' : 'demo'} />
            </ScrollView>
          ) : null}
          {showBoard ? (
            <ScrollView style={{ position: 'absolute', left: 8, right: 8, top: 8, bottom: 8 }} contentContainerStyle={{ paddingBottom: 8 }}>
              <MarketBoard api={api} width={width - 16} onClose={() => setShowBoard(false)} />
            </ScrollView>
          ) : null}

          {chaseId && chaseId !== selected ? (
            <Pressable onPress={stopChase} accessibilityRole="button" accessibilityLabel="Stop following"
              style={{ position: 'absolute', alignSelf: 'center', top: 10, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, backgroundColor: 'rgba(7,11,20,0.9)', borderWidth: 1, borderColor: GREEN }}>
              <Ionicons name="videocam" size={13} color={GREEN} />
              <Text style={{ color: '#E2E8F0', fontSize: 12, fontFamily: 'Inter_700Bold' }}>Following {posesRef.current[chaseId]?.name ?? 'bot'}</Text>
              <Ionicons name="close" size={14} color="#94A3B8" />
            </Pressable>
          ) : null}
          {info ? (
            <View style={{ position: 'absolute', left: 10, right: 10, bottom: 10, borderRadius: 14, padding: 12, backgroundColor: 'rgba(7,11,20,0.9)', borderWidth: 1, borderColor: info.tone === 'live' ? MODE_COLOR.live : info.tone === 'good' ? GREEN : info.tone === 'bad' ? '#F87171' : '#334155' }}>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                {info.image ? <Image source={ART[info.image]} style={{ width: 64, height: 64, borderRadius: 10 }} /> : null}
                <View style={{ flex: 1 }}>
                  <View style={[s.rowBetween, { marginBottom: 4 }]}>
                    <Text style={{ color: '#F8FAFC', fontFamily: 'Inter_700Bold', fontSize: 13, flex: 1 }} numberOfLines={1}>{info.title}</Text>
                    <Pressable onPress={() => { setSelected(null); focus.current = null; }} accessibilityRole="button" accessibilityLabel="Close">
                      <Ionicons name="close" size={16} color="#94A3B8" />
                    </Pressable>
                  </View>
                  {info.lines.slice(0, 7).map((l, i) => (
                    <Text key={i} style={{ color: '#CBD5E1', fontSize: 11, lineHeight: 15 }} numberOfLines={2}>{l}</Text>
                  ))}
                  <View style={{ flexDirection: 'row', gap: 14, alignItems: 'center', marginTop: 6, flexWrap: 'wrap' }}>
                    {selected && posesRef.current[selected] ? (
                      <Pressable
                        onPress={() => (chaseId === selected ? stopChase() : startChase(selected))}
                        accessibilityRole="switch"
                        accessibilityState={{ checked: chaseId === selected }}
                        accessibilityLabel={chaseId === selected ? 'Stop following this bot' : 'Follow this bot in third person'}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: 1, borderColor: chaseId === selected ? GREEN : '#60A5FA', backgroundColor: chaseId === selected ? 'rgba(34,197,94,0.15)' : 'transparent' }}>
                        <Ionicons name={chaseId === selected ? 'videocam' : 'videocam-outline'} size={13} color={chaseId === selected ? GREEN : '#60A5FA'} />
                        <Text style={{ color: chaseId === selected ? GREEN : '#60A5FA', fontSize: 12, fontFamily: 'Inter_700Bold' }}>{chaseId === selected ? 'Focused · tap to stop' : 'Focus'}</Text>
                      </Pressable>
                    ) : null}
                    {info.chart && !member ? (
                      <Pressable onPress={() => router.push(info.chart as never)} accessibilityRole="button" style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                        <Ionicons name="stats-chart" size={13} color="#FACC15" />
                        <Text style={{ color: '#FACC15', fontSize: 12, fontFamily: 'Inter_700Bold' }}>Watch on chart</Text>
                      </Pressable>
                    ) : null}
                    {info.tradeId && !member ? (
                      <Pressable
                        disabled={closing}
                        accessibilityRole="button"
                        accessibilityLabel={armedClose === info.tradeId ? 'Confirm force close' : 'Force close this trade'}
                        onPress={async () => {
                          const id = info.tradeId!;
                          if (armedClose !== id) {
                            setArmedClose(id);
                            setTimeout(() => setArmedClose((cur) => (cur === id ? null : cur)), 4_000);
                            return;
                          }
                          setArmedClose(null);
                          setClosing(true);
                          setCloseMsg('');
                          try {
                            await api(`/trades/${encodeURIComponent(id)}/close`, 'POST');
                            setCloseMsg('Closed at market.');
                            setSelected(null);
                            await loadTrades();
                          } catch (e) {
                            setCloseMsg(e instanceof Error ? e.message : 'Close failed');
                          } finally {
                            setClosing(false);
                          }
                        }}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8, borderWidth: 1, borderColor: '#F87171', backgroundColor: armedClose === info.tradeId ? '#F87171' : 'transparent' }}>
                        <Ionicons name="close-circle-outline" size={13} color={armedClose === info.tradeId ? '#0B1220' : '#F87171'} />
                        <Text style={{ color: armedClose === info.tradeId ? '#0B1220' : '#F87171', fontSize: 12, fontFamily: 'Inter_700Bold' }}>
                          {closing ? 'Closing…' : armedClose === info.tradeId ? `Tap again${info.live ? ' (LIVE)' : ''}` : 'Force close'}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {closeMsg ? <Text style={{ color: /fail|didn't|not found/i.test(closeMsg) ? '#F87171' : '#4ADE80', fontSize: 11, marginTop: 4 }}>{closeMsg}</Text> : null}
                </View>
              </View>
            </View>
          ) : null}
        </View>
        {/* Legend under the scene, so nothing overlaps it. */}
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', columnGap: 12, rowGap: 4, paddingHorizontal: 12, paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#1E293B' }}>
          <Legend color="#FF7A00" text={member ? 'your bot (tap it)' : 'bot (tap it)'} />
          {member ? null : <Legend color="#22D3EE" text="agent online" />}
          <Legend color="#4ADE80" text="trade up / win" />
          <Legend color="#F87171" text="trade down / loss" />
          {member ? null : <Legend color="#FACC15" text="Crypto coin" />}
        </View>
        </>
      ) : null}
    </Card>
  );
}

function RoundBtn({ icon, onPress }: { icon: React.ComponentProps<typeof Ionicons>['name']; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: 'rgba(15,23,42,0.85)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#334155' }} accessibilityRole="button">
      <Ionicons name={icon} size={16} color="#E2E8F0" />
    </Pressable>
  );
}

function Legend({ color, text }: { color: string; text: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
      <Text style={{ color: '#94A3B8', fontSize: 10 }}>{text}</Text>
    </View>
  );
}

// Fixed star field (x, y as fractions; radius px).
/** Day clouds: x, y (share of the scene), width (share of its width). */
const CLOUDS: Array<[number, number, number]> = [[0.42, 0.08, 0.09], [0.78, 0.14, 0.07], [0.08, 0.2, 0.06], [0.62, 0.04, 0.05]];
const STARS: Array<[number, number, number]> = Array.from({ length: 28 }, (_, i) => [
  ((i * 37) % 100) / 100,
  ((i * 53) % 100) / 100,
  0.6 + ((i * 7) % 3) * 0.35,
]);
