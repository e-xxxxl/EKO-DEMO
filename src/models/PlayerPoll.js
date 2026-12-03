import mongoose from "mongoose";

// A fan vote the club runs on the website: Player of the Month or Player of the
// Season. The admin picks the nominees from the squad, a deadline, and whether
// fans can watch the results live. The votes themselves are kept in
// PlayerPollBallot (one row per vote), never on this document.
const playerPollSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["month", "season"], required: true },
    title: { type: String, required: true, trim: true, maxlength: 140 },
    description: { type: String, trim: true, maxlength: 600 },

    // Player of the Month: the month (1 to 12) and year it is for.
    month: { type: Number, min: 1, max: 12 },
    year: { type: Number, min: 2020, max: 2100 },
    // Player of the Season: the season it is for, for example "2026" or "2026/27".
    season: { type: String, trim: true, maxlength: 20 },

    nominees: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: "Player" }],
      validate: [(v) => v.length >= 2 && v.length <= 20, "Nominate between 2 and 20 players"],
    },

    // Voting stops at this moment. The admin can move it, or close the vote early.
    endsAt: { type: Date, required: true },

    // Fans see the running totals while voting is open. Once voting has ended,
    // the totals are for the admin only, whatever this is set to.
    showLiveResults: { type: Boolean, default: false },

    // Switched off, the vote is hidden from the public site (a draft, or withdrawn).
    isPublished: { type: Boolean, default: true },
  },
  { timestamps: true }
);

playerPollSchema.index({ endsAt: -1 });

playerPollSchema.methods.isOpen = function () {
  return this.isPublished && this.endsAt.getTime() > Date.now();
};

export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export default mongoose.model("PlayerPoll", playerPollSchema);
