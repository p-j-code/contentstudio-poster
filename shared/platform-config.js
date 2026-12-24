const DEFAULT_META_GRAPH_VERSION = "v26.0";

function metaGraphVersion(env = process.env) {
  const version = String(env.META_GRAPH_VERSION || DEFAULT_META_GRAPH_VERSION).trim();
  if (!/^v\d{1,2}\.0$/.test(version)) {
    throw new Error(`Invalid META_GRAPH_VERSION "${version}"; expected vNN.0 (for example v26.0)`);
  }
  return version;
}

function metaGraphBase(env = process.env) {
  return `https://graph.facebook.com/${metaGraphVersion(env)}`;
}

function facebookGroupPostingEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.FB_GROUP_POSTING_ENABLED || "").trim());
}

module.exports = {
  DEFAULT_META_GRAPH_VERSION,
  metaGraphVersion,
  metaGraphBase,
  facebookGroupPostingEnabled,
};
