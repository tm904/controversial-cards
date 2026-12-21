// Pure game rules. Every function mutates the Room it is given and throws GameError
// for invalid moves. No I/O, timers or connections here — see lib/server/store.ts.

import { BUILT_IN_PACKS } from "@/lib/packs";
import { pickCount, stripControlChars, validatePackInput } from "./cards";
import type {
  Action,
  AnswerCard,
  CardPack,
  Deck,
  GameMode,
  PackSummary,
  Player,
  PromptCard,
  Room,
  RoomView,
  Round,
  Submission,
} from "./types";

import {
  DEFAULT_MODE,
  DEFAULT_POINTS_TO_WIN,
  HAND_SIZE,
  MAX_CUSTOM_PACKS,
  MAX_NAME_LENGTH,
  MAX_PLAYERS,
  MAX_POINTS_TO_WIN,
  MIN_PLAYERS_TO_CONTINUE,
  MIN_PLAYERS_TO_START,
  MIN_PLAYERS_TO_VOTE,
  MIN_POINTS_TO_WIN,
  RESULT_DELAY_MS,
} from "./constants";

export * from "./constants";

export class GameError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = "GameError";
  }
}

// ---------------------------------------------------------------------------
// Randomness

export function randomId(): string {
  return crypto.randomUUID();
}

export function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function randomInt(max: number): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] % max;
}

// ---------------------------------------------------------------------------
// Room and players

export function createRoom(code: string, hostName: string, now = Date.now()): { room: Room; player: Player } {
  const player = newPlayer(cleanName(hostName), now);
  const room: Room = {
    code,
    hostId: player.id,
    phase: "lobby",
    players: [player],
    settings: {
      packIds: BUILT_IN_PACKS.length > 0 ? [BUILT_IN_PACKS[0].id] : [],
      pointsToWin: DEFAULT_POINTS_TO_WIN,
      handSize: HAND_SIZE,
      mode: DEFAULT_MODE,
    },
    customPacks: [],
    answers: { draw: [], discard: [] },
    prompts: { draw: [], discard: [] },
    round: null,
    roundNumber: 0,
    judgeQueue: [],
    lastJudgeId: null,
    winnerId: null,
    notice: null,
    createdAt: now,
    updatedAt: now,
  };
  return { room, player };
}

/**
 * Adds a player. A name matching an inactive player reclaims that seat (score and hand),
 * so someone who lost their tab can get back in.
 */
export function addPlayer(room: Room, name: string, now = Date.now()): Player {
  const clean = cleanName(name);
  const existing = room.players.find((p) => p.name.toLowerCase() === clean.toLowerCase());
  if (existing) {
    if (existing.active) throw new GameError("That name is already taken in this room.", 409);
    existing.token = randomId();
    existing.active = true;
    ensureActiveHost(room);
    resumeIfPaused(room);
    touch(room, now);
    return existing;
  }
  if (room.players.length >= MAX_PLAYERS) throw new GameError("This room is full.", 409);

  const player = newPlayer(clean, now);
  room.players.push(player);
  if (room.phase !== "lobby") {
    // Joins mid-game: dealt in now, plays from the next round, and gets a judge turn this cycle.
    player.hand = drawAnswers(room, room.settings.handSize);
    if (room.phase !== "gameOver") room.judgeQueue.splice(randomInt(room.judgeQueue.length + 1), 0, player.id);
  }
  ensureActiveHost(room);
  resumeIfPaused(room);
  touch(room, now);
  return player;
}

/** Removes a player for good (left or kicked). Returns false when the room is now empty. */
export function removePlayer(room: Room, playerId: string, now = Date.now()): boolean {
  const player = getPlayer(room, playerId);
  room.players = room.players.filter((p) => p.id !== playerId);
  room.answers.discard.push(...player.hand);
  room.judgeQueue = room.judgeQueue.filter((id) => id !== playerId);
  if (room.players.length === 0) return false;

  ensureActiveHost(room);
  handleDeparture(room, player, true, now);
  touch(room, now);
  return true;
}

/** Marks a player as connected or away. Away players are skipped as judge and submitter. */
export function setActive(room: Room, playerId: string, active: boolean, now = Date.now()): void {
  const player = room.players.find((p) => p.id === playerId);
  if (!player || player.active === active) return;
  player.active = active;
  ensureActiveHost(room);
  if (active) resumeIfPaused(room);
  else handleDeparture(room, player, false, now);
  touch(room, now);
}

/** Keeps the host role with someone who is present: an away or departed host hands it on. */
function ensureActiveHost(room: Room): void {
  const host = room.players.find((p) => p.id === room.hostId);
  if (host?.active) return;
  const next = room.players.find((p) => p.active) ?? (host ? undefined : room.players[0]);
  if (next) room.hostId = next.id;
}

function handleDeparture(room: Room, player: Player, removed: boolean, now: number): void {
  if (isInGame(room) && activePlayers(room).length < MIN_PLAYERS_TO_CONTINUE) {
    pauseGame(room);
    return;
  }
  const round = room.round;
  if (round && (room.phase === "playing" || room.phase === "judging")) {
    if (round.judgeId === player.id) {
      cancelRound(room, `${player.name} ${removed ? "left" : "went away"}, so the round restarts with a new judge.`);
      return;
    }
    if (removed) {
      round.participantIds = round.participantIds.filter((id) => id !== player.id);
      const own = round.submissions.find((s) => s.playerId === player.id);
      if (own) {
        round.submissions = round.submissions.filter((s) => s !== own);
        room.answers.discard.push(...own.cards);
      }
      // Their vote goes, and so do votes for their answer: those voters choose again.
      round.votes = round.votes.filter((v) => v.playerId !== player.id && v.submissionId !== own?.id);
      if (room.phase === "judging" && round.submissions.length === 0) {
        cancelRound(room, "Every submission was withdrawn, so the round restarts.");
        return;
      }
    }
    maybeStartJudging(room, now);
    maybeFinishVoting(room, now);
  }
}

/**
 * Too few players are here to go on, for example because someone's phone went to sleep.
 * Rather than ending, the game waits with scores and hands kept. A round in progress is put
 * back and starts over once enough players are back (see resumeIfPaused).
 */
function pauseGame(room: Room): void {
  if (room.phase === "roundResult") discardRound(room);
  else abandonRound(room);
  pause(room);
}

function pause(room: Room): void {
  room.phase = "paused";
  room.round = null;
  room.notice = null;
}

/** Deals a new round once a paused game has enough players again. */
function resumeIfPaused(room: Room): void {
  if (room.phase !== "paused" || activePlayers(room).length < MIN_PLAYERS_TO_CONTINUE) return;
  startRound(room);
  if (room.round) room.notice = "Enough players are back, so the game goes on.";
}

// ---------------------------------------------------------------------------
// Actions

/** Applies a player's action. Returns extra data for the caller (e.g. a new pack id). */
export function applyAction(room: Room, playerId: string, action: Action, now = Date.now()): { packId?: string } {
  getPlayer(room, playerId);
  const previousNotice = room.notice;
  room.notice = null;
  try {
    const result = dispatch(room, playerId, action, now);
    touch(room, now);
    return result;
  } catch (error) {
    // Moves are validated before anything changes, so a rejected move leaves the room as it was.
    room.notice = previousNotice;
    throw error;
  }
}

function dispatch(room: Room, playerId: string, action: Action, now: number): { packId?: string } {
  let result: { packId?: string } = {};
  switch (action?.type) {
    case "updateSettings":
      updateSettings(room, playerId, action.packIds, action.pointsToWin, action.mode);
      break;
    case "importPack":
      result = { packId: importPack(room, playerId, action.name, action.prompts, action.answers) };
      break;
    case "removePack":
      removePack(room, playerId, action.packId);
      break;
    case "startGame":
      startGame(room, playerId);
      break;
    case "submit":
      submit(room, playerId, action.cardIds, now);
      break;
    case "pickWinner":
      pickWinner(room, playerId, action.submissionId, now);
      break;
    case "vote":
      vote(room, playerId, action.submissionId, now);
      break;
    case "nextRound":
      if (room.hostId !== playerId && room.round?.judgeId !== playerId) {
        throw new GameError(
          room.round?.voting ? "Only the host can start the next round." : "Only the host or the judge can start the next round.",
          403,
        );
      }
      nextRound(room);
      break;
    case "kick":
      requireHost(room, playerId);
      if (action.playerId === playerId) throw new GameError("You can't kick yourself. Leave the room instead.");
      if (!room.players.some((p) => p.id === action.playerId)) throw new GameError("That player isn't in the room.", 404);
      removePlayer(room, action.playerId, now);
      break;
    case "leave":
      removePlayer(room, playerId, now);
      break;
    case "backToLobby":
      requireHost(room, playerId);
      if (room.phase === "lobby") throw new GameError("The room is already in the lobby.");
      returnToLobby(room, null);
      break;
    default:
      throw new GameError("Unknown action.");
  }
  return result;
}

const MODES: readonly GameMode[] = ["vote", "judge"];

function updateSettings(room: Room, playerId: string, packIds: unknown, pointsToWin: unknown, mode: unknown): void {
  requireHost(room, playerId);
  requirePhase(room, "lobby", "gameOver");
  if (packIds !== undefined) {
    if (!Array.isArray(packIds) || !packIds.every((id) => typeof id === "string")) {
      throw new GameError("packIds must be a list of pack ids.");
    }
    const known = new Set(allPacks(room).map((p) => p.id));
    const unknown = packIds.find((id) => !known.has(id));
    if (unknown) throw new GameError(`Unknown card set: ${unknown}`, 404);
  }
  if (
    pointsToWin !== undefined &&
    (typeof pointsToWin !== "number" ||
      !Number.isInteger(pointsToWin) ||
      pointsToWin < MIN_POINTS_TO_WIN ||
      pointsToWin > MAX_POINTS_TO_WIN)
  ) {
    throw new GameError(`Points to win must be a whole number from ${MIN_POINTS_TO_WIN} to ${MAX_POINTS_TO_WIN}.`);
  }
  if (mode !== undefined && !MODES.includes(mode as GameMode)) {
    throw new GameError(`Game mode must be one of: ${MODES.join(", ")}.`);
  }
  // Apply only once everything is valid, so a rejected change leaves the settings as they were.
  if (packIds !== undefined) room.settings.packIds = [...new Set(packIds as string[])];
  if (pointsToWin !== undefined) room.settings.pointsToWin = pointsToWin as number;
  if (mode !== undefined) room.settings.mode = mode as GameMode;
}

function importPack(room: Room, playerId: string, name: unknown, prompts: unknown, answers: unknown): string {
  requireHost(room, playerId);
  requirePhase(room, "lobby", "gameOver");
  if (room.customPacks.length >= MAX_CUSTOM_PACKS) {
    throw new GameError(`A room can hold at most ${MAX_CUSTOM_PACKS} imported card sets.`);
  }
  const result = validatePackInput(name, prompts, answers);
  if (!result.ok) throw new GameError(result.errors.slice(0, 5).join(" "));
  const pack: CardPack = { id: `custom-${randomId().slice(0, 8)}`, ...result.pack };
  room.customPacks.push(pack);
  room.settings.packIds.push(pack.id);
  return pack.id;
}

function removePack(room: Room, playerId: string, packId: string): void {
  requireHost(room, playerId);
  requirePhase(room, "lobby", "gameOver");
  if (!room.customPacks.some((p) => p.id === packId)) throw new GameError("Only imported card sets can be removed.", 404);
  room.customPacks = room.customPacks.filter((p) => p.id !== packId);
  room.settings.packIds = room.settings.packIds.filter((id) => id !== packId);
}

function startGame(room: Room, playerId: string): void {
  requireHost(room, playerId);
  requirePhase(room, "lobby", "gameOver");
  const players = activePlayers(room);
  if (players.length < MIN_PLAYERS_TO_START) {
    throw new GameError(`You need at least ${MIN_PLAYERS_TO_START} players to start.`);
  }
  const packs = allPacks(room).filter((p) => room.settings.packIds.includes(p.id));
  if (packs.length === 0) throw new GameError("Pick at least one card set.");

  const promptTexts = unique(packs.flatMap((p) => p.prompts));
  const answerTexts = unique(packs.flatMap((p) => p.answers));
  const neededAnswers = room.players.length * (room.settings.handSize + 1);
  if (promptTexts.length === 0) throw new GameError("The selected card sets have no questions.");
  if (answerTexts.length < neededAnswers) {
    throw new GameError(
      `The selected card sets have ${answerTexts.length} answers, but ${room.players.length} players need at least ${neededAnswers}.`,
    );
  }

  room.prompts = {
    draw: shuffle(promptTexts.map((text, i) => ({ id: `q${i}`, text, pick: pickCount(text) }))),
    discard: [],
  };
  room.answers = { draw: shuffle(answerTexts.map((text, i) => ({ id: `a${i}`, text }))), discard: [] };
  for (const p of room.players) {
    p.score = 0;
    p.hand = [];
  }
  room.round = null;
  room.roundNumber = 0;
  room.judgeQueue = [];
  room.lastJudgeId = null;
  room.winnerId = null;
  startRound(room);
}

function submit(room: Room, playerId: string, cardIds: unknown, now: number): void {
  requirePhase(room, "playing");
  const round = room.round!;
  if (round.judgeId === playerId && !round.twoPlayer) throw new GameError("The judge doesn't play cards this round.", 403);
  if (!round.participantIds.includes(playerId)) throw new GameError("You'll be dealt in next round.", 403);
  if (round.submissions.some((s) => s.playerId === playerId)) throw new GameError("You already played this round.");
  if (!Array.isArray(cardIds) || !cardIds.every((id) => typeof id === "string")) {
    throw new GameError("cardIds must be a list of card ids.");
  }
  if (cardIds.length !== round.prompt.pick) throw new GameError(`Play exactly ${round.prompt.pick} card(s).`);
  if (new Set(cardIds).size !== cardIds.length) throw new GameError("You can't play the same card twice.");

  const player = getPlayer(room, playerId);
  const cards = cardIds.map((id) => {
    const card = player.hand.find((c) => c.id === id);
    if (!card) throw new GameError("That card isn't in your hand.");
    return card;
  });
  player.hand = player.hand.filter((c) => !cardIds.includes(c.id));
  round.submissions.push({ id: randomId(), playerId, cards });
  maybeStartJudging(room, now);
}

function pickWinner(room: Room, playerId: string, submissionId: unknown, now: number): void {
  requirePhase(room, "judging");
  const round = room.round!;
  if (round.voting) throw new GameError("Everyone votes this round. Vote for your favourite answer instead.", 403);
  if (round.judgeId !== playerId) throw new GameError("Only the judge picks the winner.", 403);
  const winning = round.submissions.find((s) => s.id === submissionId);
  if (!winning) throw new GameError("That submission doesn't exist.", 404);
  finishRound(room, [winning], now);
}

function vote(room: Room, playerId: string, submissionId: unknown, now: number): void {
  requirePhase(room, "judging");
  const round = room.round!;
  if (!round.voting) throw new GameError("The judge picks the winner this round.", 403);
  if (!round.participantIds.includes(playerId)) throw new GameError("You'll get to vote from the next round.", 403);
  if (round.votes.some((v) => v.playerId === playerId)) throw new GameError("You already voted this round.");
  const choice = round.submissions.find((s) => s.id === submissionId);
  if (!choice) throw new GameError("That submission doesn't exist.", 404);
  if (choice.playerId === playerId) throw new GameError("You can't vote for your own answer.");
  round.votes.push({ playerId, submissionId: choice.id });
  maybeFinishVoting(room, now);
}

/**
 * Scores the winning submissions and shows the result. The game ends once someone has
 * reached the target and leads on their own; players tied at the top (possible after a
 * tied vote) play on until one of them is ahead.
 */
function finishRound(room: Room, winning: Submission[], now: number): void {
  const round = room.round!;
  round.winnerSubmissionIds = winning.map((s) => s.id);
  for (const s of winning) getPlayer(room, s.playerId).score += 1;

  const top = Math.max(...room.players.map((p) => p.score));
  const leaders = room.players.filter((p) => p.score === top);
  if (top >= room.settings.pointsToWin && leaders.length === 1) {
    room.phase = "gameOver";
    room.winnerId = leaders[0].id;
    round.nextRoundAt = null;
  } else {
    room.phase = "roundResult";
    round.nextRoundAt = now + RESULT_DELAY_MS;
  }
}

/** Ends the shown round result and deals the next round. Called by players or the store's timer. */
export function nextRound(room: Room): void {
  requirePhase(room, "roundResult");
  discardRound(room);
  room.notice = null;
  startRound(room);
}

// ---------------------------------------------------------------------------
// Round mechanics

/** Deals the next round. Callers have already cleared the previous round's cards away. */
function startRound(room: Room): void {
  const active = activePlayers(room);
  if (active.length < MIN_PLAYERS_TO_CONTINUE) {
    pause(room);
    return;
  }
  // With only two players the judge (the leader) plays as well, so both answers compete.
  // Voting needs a third player: two voters could only ever vote for each other.
  const twoPlayer = active.length === 2;
  const voting = room.settings.mode === "vote" && active.length >= MIN_PLAYERS_TO_VOTE;
  const judgeId = voting ? null : nextJudge(room);
  const prompt = drawPrompt(room);
  const plays = (p: Player) => voting || twoPlayer || p.id !== judgeId;

  // Hands are topped up to the hand size, and for "Draw 2, Pick 3" prompts to pick - 1
  // above it. Topping up (rather than adding) keeps a restarted round from dealing twice.
  refillHands(room);
  const target = room.settings.handSize + (prompt.pick >= 3 ? prompt.pick - 1 : 0);
  for (const p of active) {
    if (plays(p) && p.hand.length < target) p.hand.push(...drawAnswers(room, target - p.hand.length));
  }
  // Someone holding fewer cards than the prompt needs (a nearly empty deck) sits the round out.
  const participantIds = active.filter((p) => plays(p) && p.hand.length >= prompt.pick).map((p) => p.id);
  if (participantIds.length === 0) {
    returnToLobby(room, "The answer deck ran out of cards, so the game ended. Add more card sets.");
    return;
  }

  room.roundNumber += 1;
  const round: Round = {
    number: room.roundNumber,
    judgeId,
    twoPlayer,
    voting,
    prompt,
    participantIds,
    submissions: [],
    votes: [],
    winnerSubmissionIds: [],
    nextRoundAt: null,
  };
  room.round = round;
  room.phase = "playing";
}

/**
 * Judges are drawn at random from a shuffled queue of active players, so the role
 * changes every round and everyone judges once per cycle before anyone repeats.
 */
function nextJudge(room: Room): string {
  const activeIds = activePlayers(room).map((p) => p.id);
  room.judgeQueue = room.judgeQueue.filter((id) => activeIds.includes(id));
  if (room.judgeQueue.length === 0) {
    const fresh = shuffle(activeIds);
    if (fresh.length > 1 && fresh[0] === room.lastJudgeId) fresh.push(fresh.shift()!);
    room.judgeQueue = fresh;
  }
  const id = room.judgeQueue.shift()!;
  room.lastJudgeId = id;
  return id;
}

function maybeStartJudging(room: Room, now: number): void {
  if (room.phase !== "playing" || !room.round) return;
  const round = room.round;
  const waiting = round.participantIds.filter((id) => {
    const p = room.players.find((pl) => pl.id === id);
    return p?.active && !round.submissions.some((s) => s.playerId === id);
  });
  if (waiting.length > 0) return;
  if (round.submissions.length === 0) {
    cancelRound(room, "Nobody was left to play a card, so the round restarts.");
    return;
  }
  round.submissions = shuffle(round.submissions);
  room.phase = "judging";
  // Nobody may be able to vote at all (e.g. the only answer is the only voter's own).
  maybeFinishVoting(room, now);
}

/** Participants still due to vote: present, not voted yet, and with someone else's answer to choose. */
function pendingVoters(room: Room): string[] {
  const round = room.round!;
  return round.participantIds.filter(
    (id) =>
      room.players.find((p) => p.id === id)?.active &&
      !round.votes.some((v) => v.playerId === id) &&
      round.submissions.some((s) => s.playerId !== id),
  );
}

/** Once every vote that can come in is in, the answers with the most votes win the round. */
function maybeFinishVoting(room: Room, now: number): void {
  if (room.phase !== "judging" || !room.round?.voting) return;
  if (pendingVoters(room).length > 0) return;
  const round = room.round;
  if (round.votes.length === 0) {
    cancelRound(room, "Nobody was left to vote, so the round restarts.");
    return;
  }
  const tally = new Map<string, number>();
  for (const v of round.votes) tally.set(v.submissionId, (tally.get(v.submissionId) ?? 0) + 1);
  const most = Math.max(...tally.values());
  finishRound(room, round.submissions.filter((s) => tally.get(s.id) === most), now);
}

/** Abandons the current round and starts a new one. */
function cancelRound(room: Room, notice: string): void {
  abandonRound(room);
  startRound(room);
  // startRound may have ended or paused the game instead; then its own state explains why.
  if (room.phase === "playing") room.notice = notice;
}

/** Puts back a round that won't be finished: played cards to their owners, the question under the deck. */
function abandonRound(room: Room): void {
  const round = room.round;
  if (!round) return;
  for (const s of round.submissions) {
    const owner = room.players.find((p) => p.id === s.playerId);
    if (owner) owner.hand.push(...s.cards);
    else room.answers.discard.push(...s.cards);
  }
  room.prompts.draw.unshift(round.prompt);
}

/** Clears a finished round's question and played cards onto the discard piles. */
function discardRound(room: Room): void {
  const round = room.round;
  if (!round) return;
  room.prompts.discard.push(round.prompt);
  for (const s of round.submissions) room.answers.discard.push(...s.cards);
}

function returnToLobby(room: Room, notice: string | null): void {
  room.phase = "lobby";
  room.round = null;
  room.judgeQueue = [];
  for (const p of room.players) p.hand = [];
  room.notice = notice;
}

function refillHands(room: Room): void {
  for (const p of room.players) {
    const missing = room.settings.handSize - p.hand.length;
    if (missing > 0) p.hand.push(...drawAnswers(room, missing));
  }
}

function drawAnswers(room: Room, count: number): AnswerCard[] {
  const drawn: AnswerCard[] = [];
  for (let i = 0; i < count; i++) {
    const card = drawFrom(room.answers);
    if (!card) break;
    drawn.push(card);
  }
  return drawn;
}

function drawPrompt(room: Room): PromptCard {
  const card = drawFrom(room.prompts);
  if (!card) throw new GameError("The question deck is empty.", 500);
  return card;
}

/** Draws from the top; reshuffles the discard pile into the deck when it runs out. */
function drawFrom<T>(deck: Deck<T>): T | undefined {
  if (deck.draw.length === 0 && deck.discard.length > 0) {
    deck.draw = shuffle(deck.discard);
    deck.discard = [];
  }
  return deck.draw.pop();
}

// ---------------------------------------------------------------------------
// Views

export function toView(room: Room, viewerId: string): RoomView {
  const me = getPlayer(room, viewerId);
  const round = room.round;
  const revealed = room.phase === "roundResult" || room.phase === "gameOver";
  const inRound = room.phase === "playing" || room.phase === "judging" || room.phase === "roundResult";
  const authorOf = (submissionId: string) => round?.submissions.find((s) => s.id === submissionId)?.playerId ?? "";

  return {
    code: room.code,
    phase: room.phase,
    you: { id: me.id, name: me.name, isHost: room.hostId === me.id, hand: me.hand },
    hostId: room.hostId,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      isHost: room.hostId === p.id,
      isJudge: inRound && round?.judgeId === p.id,
      active: p.active,
      hasSubmitted: !!round?.submissions.some((s) => s.playerId === p.id),
      hasVoted: !!round?.votes.some((v) => v.playerId === p.id),
    })),
    settings: { ...room.settings, packIds: [...room.settings.packIds] },
    packs: allPacks(room).map(summarize),
    round: round && {
      number: round.number,
      judgeId: round.judgeId,
      twoPlayer: round.twoPlayer,
      voting: round.voting,
      prompt: round.prompt,
      participantIds: [...round.participantIds],
      submittedCount: round.submissions.length,
      voterIds: round.voting
        ? round.participantIds.filter((id) => round.submissions.some((s) => s.playerId !== id))
        : [],
      votedCount: round.votes.length,
      submissions:
        room.phase === "playing"
          ? []
          : round.submissions.map((s) => ({
              id: s.id,
              cards: s.cards,
              playerId: revealed ? s.playerId : null,
              yours: s.playerId === viewerId,
              votes: revealed && round.voting ? round.votes.filter((v) => v.submissionId === s.id).length : null,
            })),
      yourSubmission: round.submissions.find((s) => s.playerId === viewerId)?.cards ?? null,
      yourVote: round.votes.find((v) => v.playerId === viewerId)?.submissionId ?? null,
      winnerSubmissionIds: [...round.winnerSubmissionIds],
      winnerPlayerIds: revealed ? round.winnerSubmissionIds.map(authorOf) : [],
      nextRoundAt: round.nextRoundAt,
    },
    winnerId: room.winnerId,
    notice: room.notice,
    minPlayers: MIN_PLAYERS_TO_START,
  };
}

// ---------------------------------------------------------------------------
// Helpers

const textEncoder = new TextEncoder();

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = textEncoder.encode(a);
  const bufB = textEncoder.encode(b);
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (bufA[i] ?? 0) ^ (bufB[i] ?? 0);
  }
  return diff === 0;
}

export function findPlayerByToken(room: Room, token: string): Player | undefined {
  if (!token) return undefined;
  let found: Player | undefined;
  for (const p of room.players) {
    if (constantTimeEqual(p.token, token)) found = p;
  }
  return found;
}

export function activePlayers(room: Room): Player[] {
  return room.players.filter((p) => p.active);
}

function allPacks(room: Room): CardPack[] {
  return [...BUILT_IN_PACKS, ...room.customPacks];
}

function summarize(pack: CardPack): PackSummary {
  return {
    id: pack.id,
    name: pack.name,
    description: pack.description,
    language: pack.language,
    license: pack.source?.license,
    promptCount: pack.prompts.length,
    answerCount: pack.answers.length,
    custom: pack.id.startsWith("custom-"),
  };
}

function isInGame(room: Room): boolean {
  return room.phase === "playing" || room.phase === "judging" || room.phase === "roundResult";
}

function getPlayer(room: Room, playerId: string): Player {
  const player = room.players.find((p) => p.id === playerId);
  if (!player) throw new GameError("You're not in this room.", 403);
  return player;
}

function requireHost(room: Room, playerId: string): void {
  if (room.hostId !== playerId) throw new GameError("Only the host can do that.", 403);
}

function requirePhase(room: Room, ...phases: Room["phase"][]): void {
  if (!phases.includes(room.phase)) throw new GameError("You can't do that right now.", 409);
}

function newPlayer(name: string, now: number): Player {
  return { id: randomId(), token: randomId(), name, score: 0, hand: [], active: true, joinedAt: now };
}

export function cleanName(name: unknown): string {
  const clean = typeof name === "string" ? stripControlChars(name).trim().replace(/\s+/g, " ") : "";
  if (!clean) throw new GameError("Enter a name.");
  if (clean.length > MAX_NAME_LENGTH) throw new GameError(`Names can be at most ${MAX_NAME_LENGTH} characters.`);
  return clean;
}

function unique(texts: string[]): string[] {
  const seen = new Set<string>();
  return texts.filter((t) => {
    const key = t.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function touch(room: Room, now: number): void {
  room.updatedAt = now;
}
