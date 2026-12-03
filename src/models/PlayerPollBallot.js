import mongoose from "mongoose";

// One vote. Nothing here identifies a person: the device and the network are kept
// only as one-way hashes, used to stop the same device voting twice in a poll and
// one network flooding it.
const ballotSchema = new mongoose.Schema(
  {
    poll: { type: mongoose.Schema.Types.ObjectId, ref: "PlayerPoll", required: true },
    player: { type: mongoose.Schema.Types.ObjectId, ref: "Player", required: true },
    deviceHash: { type: String, required: true },
    ipHash: { type: String, required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// One vote per device per poll, enforced by the database itself.
ballotSchema.index({ poll: 1, deviceHash: 1 }, { unique: true });
ballotSchema.index({ poll: 1, player: 1 });
ballotSchema.index({ poll: 1, ipHash: 1, createdAt: -1 });

export default mongoose.model("PlayerPollBallot", ballotSchema);
