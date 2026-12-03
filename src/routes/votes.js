import { Router } from "express";
import crypto from "crypto";
import mongoose from "mongoose";
import rateLimit from "express-rate-limit";
import PlayerPoll from "../models/PlayerPoll.js";
import PlayerPollBallot from "../models/PlayerPollBallot.js";

const router = Router();

// Public voting: Player of the Month and Player of the Season.
//
// What fans may see is decided HERE, not in the page:
//  - while voting is open, the running totals are sent only if the admin switched
//    "show results live" on;
//  - once voting has ended, no totals are ever sent. Only the admin sees the tally.

// One person tapping "vote" is one request, so this is generous enough for a
// whole campus sharing a mobile-network address and still stops scripted floods.
const voteLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false });
const MAX_VOTES_PER_NETWORK_PER_DAY = 150;

const VOTER_ID = /^[A-Za-z0-9_-]{16,64}$/;
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const deviceHashFor = (voterId, pollId) => sha(`${voterId}:${pollId}:device`);
const ipHashFor = (ip, pollId) => sha(`${ip}:${pollId}:${process.env.JWT_SECRET || "ip"}`);

const NOMINEE_FIELDS = "name slug position squadNumber photoUrl photoCutout";

// Votes per nominee for one poll: { total, counts: { playerId: n } }.
export async function tallyFor(pollId) {
  const rows = await PlayerPollBallot.aggregate([
    { $match: { poll: new mongoose.Types.ObjectId(String(pollId)) } },
    { $group: { _id: "$player", votes: { $sum: 1 } } },
  ]);
  const counts = {};
  let total = 0;
  for (const r of rows) {
    counts[String(r._id)] = r.votes;
    total += r.votes;
  }
  return { total, counts };
}

const statusOf = (poll) => (poll.endsAt.getTime() > Date.now() ? "open" : "closed");

// GET /api/votes : the votes to show on the site, open ones first, plus ones that
// closed in the last two months so a link shared earlier still lands somewhere sensible.
router.get("/", async (_req, res, next) => {
  try {
    const since = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
    const polls = await PlayerPoll.find({ isPublished: true, endsAt: { $gte: since } })
      .populate({ path: "nominees", select: "name photoUrl photoCutout" })
      .lean();

    const items = polls
      .map((p) => ({
        _id: p._id,
        type: p.type,
        title: p.title,
        description: p.description || "",
        month: p.month,
        year: p.year,
        season: p.season,
        endsAt: p.endsAt,
        status: statusOf(p),
        showLiveResults: p.showLiveResults,
        nomineeCount: p.nominees.length,
        photos: p.nominees
          .filter((n) => n.photoUrl)
          .slice(0, 4)
          .map((n) => ({ name: n.name, photoUrl: n.photoUrl, photoCutout: Boolean(n.photoCutout) })),
      }))
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "open" ? -1 : 1;
        return a.status === "open" ? new Date(a.endsAt) - new Date(b.endsAt) : new Date(b.endsAt) - new Date(a.endsAt);
      });

    res.json(items);
  } catch (err) {
    next(err);
  }
});

// GET /api/votes/:id : one vote with its nominees. Send the browser's voter id in
// the `x-voter-id` header to find out whether this device has already voted.
router.get("/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Vote not found" });
    const poll = await PlayerPoll.findOne({ _id: req.params.id, isPublished: true })
      .populate({ path: "nominees", select: NOMINEE_FIELDS })
      .lean();
    if (!poll) return res.status(404).json({ error: "Vote not found" });

    const status = statusOf(poll);
    const nominees = [...poll.nominees].sort((a, b) => (a.squadNumber ?? 999) - (b.squadNumber ?? 999));

    let myChoice = null;
    const voterId = req.headers["x-voter-id"];
    if (typeof voterId === "string" && VOTER_ID.test(voterId)) {
      const mine = await PlayerPollBallot.findOne({ poll: poll._id, deviceHash: deviceHashFor(voterId, poll._id) }).select("player").lean();
      if (mine) myChoice = String(mine.player);
    }

    // Totals leave the server only while voting is open AND the admin allowed it.
    const results = status === "open" && poll.showLiveResults ? await tallyFor(poll._id) : null;

    res.json({
      _id: poll._id,
      type: poll.type,
      title: poll.title,
      description: poll.description || "",
      month: poll.month,
      year: poll.year,
      season: poll.season,
      endsAt: poll.endsAt,
      status,
      showLiveResults: poll.showLiveResults,
      serverTime: new Date().toISOString(),
      nominees,
      myChoice,
      results,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/votes/:id/vote  { playerId, voterId }
router.post("/:id/vote", voteLimiter, async (req, res, next) => {
  try {
    const { playerId, voterId, website } = req.body || {};
    // A hidden "website" box that people never see: only a bot fills it in.
    if (website) return res.status(400).json({ error: "Could not record the vote" });
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(playerId)) {
      return res.status(400).json({ error: "Pick a player to vote for" });
    }
    if (typeof voterId !== "string" || !VOTER_ID.test(voterId)) {
      return res.status(400).json({ error: "Could not identify this browser. Refresh the page and try again." });
    }

    const poll = await PlayerPoll.findOne({ _id: req.params.id, isPublished: true });
    if (!poll) return res.status(404).json({ error: "Vote not found" });
    if (!poll.isOpen()) return res.status(409).json({ error: "Voting has closed", status: "closed" });
    if (!poll.nominees.some((n) => String(n) === String(playerId))) {
      return res.status(400).json({ error: "That player is not one of the nominees" });
    }

    // One network flooding a vote: a very high ceiling, so shared mobile and campus
    // connections are never blocked in normal use.
    const ipHash = ipHashFor(req.ip, poll._id);
    const recent = await PlayerPollBallot.countDocuments({
      poll: poll._id,
      ipHash,
      createdAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    });
    if (recent >= MAX_VOTES_PER_NETWORK_PER_DAY) {
      return res.status(429).json({ error: "Too many votes from this network today. Please try again tomorrow." });
    }

    try {
      await PlayerPollBallot.create({ poll: poll._id, player: playerId, deviceHash: deviceHashFor(voterId, poll._id), ipHash });
    } catch (err) {
      if (err?.code === 11000) {
        const mine = await PlayerPollBallot.findOne({ poll: poll._id, deviceHash: deviceHashFor(voterId, poll._id) }).select("player").lean();
        return res.status(409).json({ error: "You have already voted in this poll", myChoice: mine ? String(mine.player) : null });
      }
      throw err;
    }

    const results = poll.showLiveResults ? await tallyFor(poll._id) : null;
    res.status(201).json({ ok: true, myChoice: String(playerId), results });
  } catch (err) {
    next(err);
  }
});

export default router;
