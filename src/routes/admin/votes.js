import { Router } from "express";
import mongoose from "mongoose";
import PlayerPoll, { MONTHS } from "../../models/PlayerPoll.js";
import PlayerPollBallot from "../../models/PlayerPollBallot.js";
import Player from "../../models/Player.js";
import { requireAuth, requireRole } from "../../middleware/auth.js";

const router = Router();

// Player of the Month / Season votes: create, edit, see the tally, close early,
// delete. The tally is only ever served from here (admin), never to the public
// once voting has ended.
router.use(requireAuth, requireRole("content_editor"));

const bad = (status, error) => ({ status, error });

// Checks a request body and turns it into the fields to save. Returns
// { data } or { error, status }.
async function clean(body, { selfId, requireFutureDeadline }) {
  const type = body.type;
  if (type !== "month" && type !== "season") return bad(400, "Choose Player of the Month or Player of the Season");

  const data = {
    type,
    description: typeof body.description === "string" ? body.description.trim().slice(0, 600) : "",
    showLiveResults: Boolean(body.showLiveResults),
    isPublished: body.isPublished === undefined ? true : Boolean(body.isPublished),
  };

  if (type === "month") {
    const month = parseInt(body.month, 10);
    const year = parseInt(body.year, 10);
    if (!(month >= 1 && month <= 12)) return bad(400, "Choose which month this vote is for");
    if (!(year >= 2020 && year <= 2100)) return bad(400, "Enter a valid year");
    data.month = month;
    data.year = year;
    data.season = undefined;
  } else {
    const season = String(body.season || "").trim().slice(0, 20);
    if (!season) return bad(400, "Enter the season this vote is for, for example 2026/27");
    data.season = season;
    data.month = undefined;
    data.year = undefined;
  }

  const title = String(body.title || "").trim().slice(0, 140);
  data.title = title || (type === "month" ? `Player of the Month: ${MONTHS[data.month - 1]} ${data.year}` : `Player of the Season: ${data.season}`);

  const endsAt = new Date(body.endsAt);
  if (Number.isNaN(endsAt.getTime())) return bad(400, "Set the date and time voting ends");
  if (requireFutureDeadline && endsAt.getTime() <= Date.now()) return bad(400, "The deadline must be in the future");
  data.endsAt = endsAt;

  const ids = [...new Set((Array.isArray(body.nominees) ? body.nominees : []).map(String))];
  if (ids.some((id) => !mongoose.isValidObjectId(id))) return bad(400, "One of the nominees is not valid");
  if (ids.length < 2) return bad(400, "Nominate at least 2 players");
  if (ids.length > 20) return bad(400, "Nominate at most 20 players");
  const found = await Player.countDocuments({ _id: { $in: ids }, role: "player" });
  if (found !== ids.length) return bad(400, "Only squad players can be nominated");
  data.nominees = ids;

  // One vote per period, so the same month or season is not run twice by mistake.
  const same =
    type === "month"
      ? { type, month: data.month, year: data.year }
      : { type, season: { $regex: `^${data.season.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } };
  if (selfId) same._id = { $ne: selfId };
  const clash = await PlayerPoll.findOne(same).select("title");
  if (clash) return bad(409, `A vote for that period already exists ("${clash.title}"). Edit that one instead.`);

  return { data };
}

// Votes per poll, for the list.
async function totalsByPoll() {
  const rows = await PlayerPollBallot.aggregate([{ $group: { _id: "$poll", votes: { $sum: 1 } } }]);
  return new Map(rows.map((r) => [String(r._id), r.votes]));
}

const statusOf = (p) => (!p.isPublished ? "hidden" : p.endsAt.getTime() > Date.now() ? "open" : "closed");

router.get("/", async (_req, res, next) => {
  try {
    const [polls, totals] = await Promise.all([
      PlayerPoll.find().sort({ endsAt: -1 }).populate({ path: "nominees", select: "name photoUrl" }).lean(),
      totalsByPoll(),
    ]);
    res.json(
      polls.map((p) => ({
        ...p,
        status: statusOf(p),
        totalVotes: totals.get(String(p._id)) || 0,
        nominees: p.nominees,
      }))
    );
  } catch (err) {
    next(err);
  }
});

// One poll for editing: nominees come back as plain ids.
router.get("/:id", async (req, res, next) => {
  try {
    const poll = await PlayerPoll.findById(req.params.id).lean();
    if (!poll) return res.status(404).json({ error: "Vote not found" });
    const total = await PlayerPollBallot.countDocuments({ poll: poll._id });
    res.json({ ...poll, nominees: poll.nominees.map(String), status: statusOf(poll), totalVotes: total });
  } catch (err) {
    next(err);
  }
});

// The full tally: every nominee ranked, with votes and share, plus votes per day.
router.get("/:id/results", async (req, res, next) => {
  try {
    const poll = await PlayerPoll.findById(req.params.id).populate({ path: "nominees", select: "name slug position squadNumber photoUrl photoCutout" }).lean();
    if (!poll) return res.status(404).json({ error: "Vote not found" });

    const [rows, byDay, first, last] = await Promise.all([
      PlayerPollBallot.aggregate([{ $match: { poll: poll._id } }, { $group: { _id: "$player", votes: { $sum: 1 } } }]),
      PlayerPollBallot.aggregate([
        { $match: { poll: poll._id } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "Africa/Lagos" } }, votes: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      PlayerPollBallot.findOne({ poll: poll._id }).sort({ createdAt: 1 }).select("createdAt").lean(),
      PlayerPollBallot.findOne({ poll: poll._id }).sort({ createdAt: -1 }).select("createdAt").lean(),
    ]);

    const counts = new Map(rows.map((r) => [String(r._id), r.votes]));
    const total = rows.reduce((sum, r) => sum + r.votes, 0);
    const ranking = poll.nominees
      .map((n) => ({
        player: n,
        votes: counts.get(String(n._id)) || 0,
        percent: total ? Math.round(((counts.get(String(n._id)) || 0) / total) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.votes - a.votes || a.player.name.localeCompare(b.player.name));

    const top = ranking[0]?.votes || 0;
    res.json({
      poll: {
        _id: poll._id,
        type: poll.type,
        title: poll.title,
        month: poll.month,
        year: poll.year,
        season: poll.season,
        endsAt: poll.endsAt,
        status: statusOf(poll),
        showLiveResults: poll.showLiveResults,
        isPublished: poll.isPublished,
      },
      total,
      ranking,
      // More than one nominee on the top score is a tie, not a winner.
      tiedForFirst: top > 0 && ranking.filter((r) => r.votes === top).length > 1,
      byDay: byDay.map((d) => ({ date: d._id, votes: d.votes })),
      firstVoteAt: first?.createdAt || null,
      lastVoteAt: last?.createdAt || null,
    });
  } catch (err) {
    next(err);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const out = await clean(req.body || {}, { requireFutureDeadline: true });
    if (out.error) return res.status(out.status).json({ error: out.error });
    const poll = await PlayerPoll.create(out.data);
    res.status(201).json(poll);
  } catch (err) {
    next(err);
  }
});

router.put("/:id", async (req, res, next) => {
  try {
    const poll = await PlayerPoll.findById(req.params.id);
    if (!poll) return res.status(404).json({ error: "Vote not found" });

    const out = await clean(req.body || {}, { selfId: poll._id, requireFutureDeadline: false });
    if (out.error) return res.status(out.status).json({ error: out.error });

    // A nominee who already has votes cannot be taken off, or those votes would vanish.
    const voted = await PlayerPollBallot.distinct("player", { poll: poll._id });
    const keep = new Set(out.data.nominees.map(String));
    const dropped = voted.filter((id) => !keep.has(String(id)));
    if (dropped.length > 0) {
      const names = (await Player.find({ _id: { $in: dropped } }).select("name").lean()).map((p) => p.name).join(", ");
      return res.status(400).json({ error: `${names} already ${dropped.length === 1 ? "has" : "have"} votes and cannot be removed from the nominees.` });
    }

    poll.set(out.data);
    await poll.save();
    res.json(poll);
  } catch (err) {
    next(err);
  }
});

// Ends voting now. It can be reopened by moving the deadline forward.
router.post("/:id/close", async (req, res, next) => {
  try {
    const poll = await PlayerPoll.findById(req.params.id);
    if (!poll) return res.status(404).json({ error: "Vote not found" });
    poll.endsAt = new Date();
    await poll.save();
    res.json(poll);
  } catch (err) {
    next(err);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const poll = await PlayerPoll.findByIdAndDelete(req.params.id);
    if (!poll) return res.status(404).json({ error: "Vote not found" });
    await PlayerPollBallot.deleteMany({ poll: poll._id });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
