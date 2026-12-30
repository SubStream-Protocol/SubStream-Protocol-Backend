const express = require('express');
const { ExaWebIntelligenceService } = require('../src/services/exaWebIntelligenceService');

/**
 * Open-web intelligence & discovery routes powered by Exa (https://exa.ai):
 *   GET  /api/exa/discover           - Semantic creator & content discovery
 *   POST /api/exa/discover           - Advanced semantic discovery with domain filters
 *   POST /api/exa/copyright-scan     - Open-web piracy & leaked transcript scanner
 *   POST /api/exa/creator-screening  - Creator KYB & adverse-media web screening
 */
function createExaDiscoveryRoutes(deps = {}) {
  const router = express.Router();
  const getService = (req) => {
    if (deps.exaService) return deps.exaService;
    if (req.app && req.app.get('exaWebIntelligenceService')) {
      return req.app.get('exaWebIntelligenceService');
    }
    return new ExaWebIntelligenceService();
  };

  const handleError = (res, error) => {
    const status =
      error.statusCode ||
      (error.code === 'EXA_API_KEY_MISSING' ? 503 : 500);
    return res.status(status).json({
      success: false,
      error: error.message || 'Exa web intelligence request failed',
    });
  };

  router.get('/discover', async (req, res) => {
    try {
      const query = req.query.q || req.query.query;
      const numResults = req.query.limit || req.query.numResults;
      const result = await getService(req).discoverCreatorsAndContent({
        query,
        numResults,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      return handleError(res, error);
    }
  });

  router.post('/discover', async (req, res) => {
    try {
      const { query, numResults, includeDomains, excludeDomains } = req.body || {};
      const result = await getService(req).discoverCreatorsAndContent({
        query,
        numResults,
        includeDomains,
        excludeDomains,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      return handleError(res, error);
    }
  });

  router.post('/copyright-scan', async (req, res) => {
    try {
      const { title, transcriptExcerpt, creatorDomain, numResults } = req.body || {};
      const result = await getService(req).scanCopyrightLeaks({
        title,
        transcriptExcerpt,
        creatorDomain,
        numResults,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      return handleError(res, error);
    }
  });

  router.post('/creator-screening', async (req, res) => {
    try {
      const { creatorName, profileUrl, walletAddress } = req.body || {};
      const result = await getService(req).screenCreatorAdverseMedia({
        creatorName,
        profileUrl,
        walletAddress,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      return handleError(res, error);
    }
  });

  return router;
}

module.exports = createExaDiscoveryRoutes;
