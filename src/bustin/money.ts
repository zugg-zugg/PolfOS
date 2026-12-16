import type { CasinoPlayer } from "../casino/casino.ts";
import { type CasinoStore, InsufficientFunds } from "../casino/store.ts";
import { type Bustin, BustinError } from "./bustin.ts";

/**
 * Bustin On (donations) and subs: chips from a viewer to a streamer, less the
 * house cut. The giver's debit, the streamer's credit and the record commit in one
 * casino transaction, with the season, self, limit and funds checks inside it.
 */

export const MESSAGE_MAX = 200;
const DAY_MS = 24 * 3600_000;
/** Each person may give this many times per window. */
const GIVES_PER_WINDOW = 5;
const GIVE_WINDOW_MS = 10_000;

export interface Donation {
  id: number;
  channel: string;
  channelName: string;
  from: string;
  fromName: string;
  amount: number;
  cut: number;
  net: number;
  message: string;
  at: number;
}

export interface Sub {
  id: number;
  channel: string;
  channelName: string;
  userId: string;
  name: string;
  price: number;
  cut: number;
  net: number;
  seasonId: number;
  at: number;
}

type Reason = "season" | "self" | "channel" | "amount" | "minDonation" | "price" | "already" | "limit" | "funds" | "rate";

class GiveRefused extends BustinError {
  readonly reason: Reason;
  constructor(status: number, reason: Reason, message: string) {
    super(status, message);
    this.reason = reason;
  }
}

export class BustinMoney {
  readonly #bustin: Bustin;
  readonly #store: CasinoStore;
  readonly #now: () => number;
  readonly #gives = new Map<string, number[]>();
  readonly #donationListeners: ((d: Donation) => void)[] = [];
  readonly #subListeners: ((s: Sub) => void)[] = [];

  constructor(o: { bustin: Bustin; casinoStore: CasinoStore; now?: () => number }) {
    this.#bustin = o.bustin;
    this.#store = o.casinoStore;
    this.#now = o.now ?? Date.now;
  }

  onDonation(fn: (d: Donation) => void): void {
    this.#donationListeners.push(fn);
  }

  onSub(fn: (s: Sub) => void): void {
    this.#subListeners.push(fn);
  }

  /** The cut and the streamer's share of an amount. */
  split(amount: number): { cut: number; net: number } {
    const cut = Math.floor((amount * this.#bustin.setting("bustinHouseCutBp")) / 10_000);
    return { cut, net: amount - cut };
  }

  /** How many more chips this person may give in the next 24 hours (Infinity = no limit). */
  allowance(userId: string): number {
    const limit = this.#bustin.setting("bustinDailyGiveLimit");
    if (limit === 0) return Infinity;
    return Math.max(0, limit - this.#bustin.store.givenSince(userId, this.#now() - DAY_MS));
  }

  isSub(userId: string, channelId: string): boolean {
    const season = this.#bustin.casino.season();
    return season !== null && this.#bustin.store.isSub(userId, channelId, season.id);
  }

  subscriptions(userId: string): string[] {
    const season = this.#bustin.casino.season();
    return season ? this.#bustin.store.subscriptions(userId, season.id) : [];
  }

  /** Bustin On: chips and a message to a streamer, shown as a splat on their stream. */
  donate(giver: CasinoPlayer, channelId: string, input: { amount: number; message?: string }, context: { ip?: string } = {}): Donation {
    const message = (input.message ?? "").replace(/\s+/g, " ").trim();
    const kind = "donation";
    try {
      if (message.length > MESSAGE_MAX) throw new GiveRefused(400, "amount", `Messages can be up to ${MESSAGE_MAX} characters.`);
      if (!Number.isSafeInteger(input.amount) || input.amount <= 0) throw new GiveRefused(400, "amount", "Pick a whole number of chips.");
      const min = this.#bustin.setting("bustinMinDonation");
      if (input.amount < min) throw new GiveRefused(400, "minDonation", `The smallest Bustin On is ${min.toLocaleString("en-US")} chips.`);
      const { channel, season, before } = this.#begin(giver, channelId, input.amount);
      const { cut, net } = this.split(input.amount);
      const t = this.#now();
      const result = this.#store.tx(() => {
        this.#checkLimit(giver.userId, input.amount);
        const giverAfter = this.#move(giver.userId, -input.amount, `bustin:donation`, t);
        const streamerAfter = this.#store.move(channel.userId, net, "bustin_get", "bustin:donation", t);
        const id = this.#bustin.store.addDonation({ channel: channel.userId, fromUser: giver.userId, amount: input.amount, cut, net, message, seasonId: season.id }, t);
        return { id, giverAfter, streamerAfter };
      });
      const d: Donation = {
        id: result.id, channel: channel.userId, channelName: channel.name, from: giver.userId, fromName: giver.name,
        amount: input.amount, cut, net, message, at: t,
      };
      this.#bustin.event("donation", giver.userId, {
        donationId: d.id, channel: channel.name, streamer: channel.userId, amount: d.amount, cut, net, message,
        seasonId: season.id, giverBefore: before.giver, giverAfter: result.giverAfter,
        streamerBefore: before.streamer, streamerAfter: result.streamerAfter, ip: context.ip,
      });
      for (const fn of this.#donationListeners) fn(d);
      return d;
    } catch (error) {
      throw this.#refused(error, kind, giver.userId, channelId, { amount: input.amount, message, ip: context.ip });
    }
  }

  /** A sub to a channel, at its price, until the season ends. */
  subscribe(player: CasinoPlayer, channelId: string, context: { ip?: string } = {}): Sub {
    try {
      const c = this.#bustin.channel(channelId);
      if (!c) throw new GiveRefused(404, "channel", "No such channel.");
      const price = c.subPrice;
      const { channel, season, before } = this.#begin(player, channelId, price);
      if (this.#bustin.store.isSub(player.userId, channelId, season.id)) throw new GiveRefused(409, "already", "You're already subscribed this season.");
      const { cut, net } = this.split(price);
      const t = this.#now();
      const result = this.#store.tx(() => {
        this.#checkLimit(player.userId, price);
        const giverAfter = this.#move(player.userId, -price, "bustin:sub", t);
        const streamerAfter = this.#store.move(channel.userId, net, "bustin_get", "bustin:sub", t);
        const id = this.#bustin.store.addSub({ channel: channel.userId, userId: player.userId, seasonId: season.id, price, cut, net }, t);
        return { id, giverAfter, streamerAfter };
      });
      const s: Sub = {
        id: result.id, channel: channel.userId, channelName: channel.name, userId: player.userId, name: player.name,
        price, cut, net, seasonId: season.id, at: t,
      };
      this.#bustin.event("sub", player.userId, {
        subId: s.id, channel: channel.name, streamer: channel.userId, price, cut, net, seasonId: season.id,
        giverBefore: before.giver, giverAfter: result.giverAfter, streamerBefore: before.streamer, streamerAfter: result.streamerAfter, ip: context.ip,
      });
      for (const fn of this.#subListeners) fn(s);
      return s;
    } catch (error) {
      throw this.#refused(error, "sub", player.userId, channelId, { ip: context.ip });
    }
  }

  /** The checks both share, outside the transaction. */
  #begin(giver: CasinoPlayer, channelId: string, amount: number) {
    const channel = this.#bustin.channel(channelId);
    if (!channel) throw new GiveRefused(404, "channel", "No such channel.");
    if (channel.userId === giver.userId) throw new GiveRefused(400, "self", "You can't give chips to your own channel.");
    const season = this.#bustin.casino.season();
    if (!season) throw new GiveRefused(409, "season", "The casino is between seasons, so chips can't be given right now.");
    if (this.#tooMany(giver.userId)) throw new GiveRefused(429, "rate", "Slow down: wait a few seconds.");
    // Both have wallets in this season: the giver is refreshed like any casino visit.
    this.#bustin.casino.enter(giver);
    if (this.#store.balance(giver.userId) < amount) throw new GiveRefused(409, "funds", "You don't have enough chips.");
    return { channel, season, before: { giver: this.#store.balance(giver.userId), streamer: this.#store.balance(channel.userId) } };
  }

  #checkLimit(userId: string, amount: number): void {
    const left = this.allowance(userId);
    if (amount > left) {
      throw new GiveRefused(409, "limit", left === 0
        ? "You've given all you can for today. Try again later."
        : `You can give ${left.toLocaleString("en-US")} more chips today.`);
    }
  }

  #move(userId: string, delta: number, ref: string, t: number): number {
    try {
      return this.#store.move(userId, delta, "bustin_give", ref, t);
    } catch (error) {
      if (error instanceof InsufficientFunds) throw new GiveRefused(409, "funds", "You don't have enough chips.");
      throw error;
    }
  }

  #tooMany(userId: string): boolean {
    const t = this.#now();
    const recent = (this.#gives.get(userId) ?? []).filter((at) => t - at < GIVE_WINDOW_MS);
    if (recent.length >= GIVES_PER_WINDOW) return true;
    recent.push(t);
    this.#gives.set(userId, recent);
    if (this.#gives.size > 10_000) this.#gives.clear();
    return false;
  }

  /** Logs a refusal and returns the error to throw. */
  #refused(error: unknown, kind: "donation" | "sub", userId: string, channelId: string, detail: Record<string, unknown>): unknown {
    if (!(error instanceof GiveRefused)) return error;
    this.#bustin.event("give.rejected", userId, { kind, reason: error.reason, channel: this.#bustin.channel(channelId)?.name ?? null, streamer: channelId, ...detail });
    return error;
  }
}
