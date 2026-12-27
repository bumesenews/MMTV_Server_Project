const { FotMobSource } = require('./fotmob');
const { SocoliveSource } = require('./socolive');
const { HighlightSource } = require('./highlight');
const { GenericStreamingSource } = require('./genericStreamingSource');
const {
  PARSER_REGISTRY,
  resolveStreamingParser,
  buildEngineStreamingSources,
  listManageableSourceNames,
  priorityMapFromSourcesDoc,
} = require('./registry');

module.exports = {
  FotMobSource,
  SocoliveSource,
  HighlightSource,
  GenericStreamingSource,
  PARSER_REGISTRY,
  resolveStreamingParser,
  buildEngineStreamingSources,
  listManageableSourceNames,
  priorityMapFromSourcesDoc,
};
