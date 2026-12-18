const mongoose = require('mongoose');

async function connectDB(mongoUri) {
  if (!mongoUri) {
    throw new Error('❌ MONGO_URI नहीं मिला! कृपया Render Environment Variables में MONGO_URI डालें।');
  }
  await mongoose.connect(mongoUri);
  console.log('✅ MongoDB Atlas से सफलतापूर्वक कनेक्ट हो गया!');
}

// 1. User Schema (Owner + Future Multi-User & In-App OTP Session)
const userSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, unique: true },
  sessionString: { type: String, default: '' },
  isApproved: { type: Boolean, default: false },
  plan: { type: String, default: 'free' },
  createdAt: { type: Date, default: Date.now }
});

// 2. Global Settings Schema (Custom Footer, Blacklist, Backup Vault & Pause)
const settingSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, unique: true },
  mainChannelLink: { type: String, default: '' },
  backupChannelLink: { type: String, default: '' },
  footerNote: { type: String, default: '' },
  blacklistWords: { type: [String], default: [] },
  backupVaultId: { type: String, default: '' },
  isGlobalPaused: { type: Boolean, default: false }
});

// 3. Channel Mapping Schema (/add द्वारा जोड़े गए चैनल्स)
const channelSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, index: true },
  sourceId: { type: String, required: true },
  sourceTitle: { type: String, default: 'Source Channel' },
  sourceUsername: { type: String, default: '' },
  targetId: { type: String, required: true },
  headerName: { type: String, required: true },
  shortCode: { type: String, required: true },
  useSequence: { type: Boolean, default: true },
  currentSequence: { type: Number, default: 0 },
  oldFilter: { type: String, default: 'all' },
  futureFilter: { type: String, default: 'all' },
  restrictedMode: { type: String, default: 'small_only' },
  maxSizeMB: { type: Number, default: 500 },
  useGrouping: { type: Boolean, default: true },
  isPaused: { type: Boolean, default: false },
  oldPass1Done: { type: Boolean, default: false },
  lastProcessedOldMsgId: { type: Number, default: 0 },
  lastTargetMsgId: { type: Number, default: null },
  totalForwarded: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now }
});

// 4. Pass 2 Reserved Tasks Schema (Restricted पोस्ट के रिजर्व सीक्वेंस नंबर)
const reservedTaskSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, index: true },
  channelDbId: { type: mongoose.Schema.Types.ObjectId, ref: 'Channel' },
  sourceId: { type: String, required: true },
  sourceMsgIds: { type: [Number], required: true },
  targetId: { type: String, required: true },
  reservedSeqNumber: { type: Number, default: 0 },
  shortCode: { type: String, default: '' },
  useSequence: { type: Boolean, default: true },
  originalCaption: { type: String, default: '' },
  fileSizeMB: { type: Number, default: 0 },
  status: { type: String, default: 'pending' },
  createdAt: { type: Date, default: Date.now }
});

// 5. Failed Posts Tracker (/failed कमांड के लिए)
const failedPostSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, index: true },
  channelDbId: { type: mongoose.Schema.Types.ObjectId, ref: 'Channel' },
  sourceId: { type: String, required: true },
  sourceTitle: { type: String, default: '' },
  sourceMsgIds: { type: [Number], required: true },
  directLink: { type: String, default: '' },
  targetId: { type: String, required: true },
  reservedSeqNumber: { type: Number, default: null },
  shortCode: { type: String, default: '' },
  useSequence: { type: Boolean, default: true },
  originalCaption: { type: String, default: '' },
  reason: { type: String, default: 'Unknown error' },
  createdAt: { type: Date, default: Date.now }
});

// 6. Duplicate Prevention Schema (एक ही फ़ाइल दोबारा न जाए)
const dedupSchema = new mongoose.Schema({
  ownerId: { type: String, required: true },
  targetId: { type: String, required: true },
  fileKey: { type: String, required: true }
});
dedupSchema.index({ ownerId: 1, targetId: 1, fileKey: 1 }, { unique: true });

// 7. Ultra-Light Mini-App Catalog (~150 Bytes/post)
const catalogSchema = new mongoose.Schema({
  ownerId: { type: String, required: true, index: true },
  msgIds: { type: [Number], required: true },
  cat: { type: String, required: true, index: true },
  title: { type: String, default: 'Untitled Media' },
  meta: { type: String, default: 'F|0|0MB' },
  createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', userSchema);
const Setting = mongoose.model('Setting', settingSchema);
const Channel = mongoose.model('Channel', channelSchema);
const ReservedTask = mongoose.model('ReservedTask', reservedTaskSchema);
const FailedPost = mongoose.model('FailedPost', failedPostSchema);
const Dedup = mongoose.model('Dedup', dedupSchema);
const Catalog = mongoose.model('Catalog', catalogSchema);

module.exports = {
  connectDB,
  User,
  Setting,
  Channel,
  ReservedTask,
  FailedPost,
  Dedup,
  Catalog
};
