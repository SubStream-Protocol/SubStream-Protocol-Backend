const DEFAULT_EXA_BASE_URL = 'https://api.exa.ai';
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_EXCERPT_CHARS = 1800;

/**
 * Redacts Exa API keys and Bearer tokens from error strings or crawled snippets.
 *
 * @param {string} text
 * @returns {string}
 */
function redactApiKeys(text) {
  if (!text) return '';
  return String(text)
    .replace(/\b(EXA_API_KEY\s*=\s*)([^\s"'`,;]+)/gi, '$1[REDACTED_API_KEY]')
    .replace(/\b(x-api-key\s*:\s*)([^\s"'`,;]+)/gi, '$1[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED_TOKEN]');
}

/**
 * Validates that a target or crawled URL uses public HTTP/HTTPS and blocks
 * SSRF cloud metadata, loopback, and RFC1918 private network addresses.
 *
 * @param {string} rawUrl
 * @returns {{ valid: true, parsed: URL } | { valid: false, reason: string }}
 */
function validatePublicHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return { valid: false, reason: 'Invalid URL syntax' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { valid: false, reason: `Disallowed URL protocol: ${parsed.protocol}` };
  }

  const host = parsed.hostname.toLowerCase();
  const blockedExact = new Set([
    'localhost',
    '127.0.0.1',
    '0.0.0.0',
    '::1',
    '[::1]',
    '169.254.169.254',
    '100.100.100.200',
    'metadata.google.internal',
    'metadata',
  ]);

  if (
    blockedExact.has(host) ||
    host.startsWith('169.254.') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return { valid: false, reason: `Blocked private or metadata host: ${host}` };
  }

  return { valid: true, parsed };
}

function truncateClean(text, maxChars = MAX_EXCERPT_CHARS) {
  const cleaned = redactApiKeys(String(text || '').trim());
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars)}... [TRUNCATED]`;
}

/**
 * ExaWebIntelligenceService
 *
 * Default web search and open-web intelligence provider for SubStream Protocol,
 * powered by Exa Search & Contents APIs (https://exa.ai):
 *   1. Semantic creator, channel, and topic discovery across the open web.
 *   2. Open-web copyright & piracy leak scanning for gated creator transcripts/articles.
 *   3. Creator KYB & adverse-media screening complementing SanctionsScreeningService.
 */
class ExaWebIntelligenceService {
  /**
   * @param {{
   *   apiKey?: string,
   *   baseUrl?: string,
   *   fetchImpl?: typeof fetch,
   *   timeoutMs?: number,
   *   maxRetries?: number,
   *   platformDomain?: string,
   *   logger?: any,
   * }} [options]
   */
  constructor(options = {}) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || process.env.EXA_API_BASE_URL || DEFAULT_EXA_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || global.fetch;
    this.timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS);
    this.maxRetries = Number(options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.platformDomain = options.platformDomain || process.env.DOMAIN || 'substream-protocol.com';
    this.logger = options.logger || console;
  }

  _resolveApiKey() {
    const key = String(this.apiKey ?? process.env.EXA_API_KEY ?? '').trim();
    if (!key) {
      const err = new Error(
        'EXA_API_KEY is not configured. Obtain an API key at https://dashboard.exa.ai/api-keys.'
      );
      err.code = 'EXA_API_KEY_MISSING';
      throw err;
    }
    return key;
  }

  async _postExa(endpointPath, payload) {
    const apiKey = this._resolveApiKey();
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Global fetch implementation is unavailable');
    }

    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchImpl(`${this.baseUrl}${endpointPath}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'User-Agent': 'substream-protocol-backend/1.0.0',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!res.ok) {
          const rawErr = redactApiKeys(await res.text().catch(() => ''));
          const statusErr = new Error(
            `Exa API ${endpointPath} failed with HTTP ${res.status}: ${rawErr.slice(0, 200) || res.statusText}`
          );
          statusErr.statusCode = res.status;

          if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
            lastError = statusErr;
            await new Promise((resolve) => setTimeout(resolve, 120 * Math.pow(2, attempt)));
            continue;
          }
          throw statusErr;
        }

        return await res.json();
      } catch (err) {
        lastError = err;
        const isTransient =
          err.name === 'AbortError' ||
          /(429|502|503|504|ETIMEDOUT|ECONNRESET)/i.test(err.message || '');
        if (isTransient && attempt < this.maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 120 * Math.pow(2, attempt)));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError || new Error('Exa API request failed');
  }

  /**
   * Semantic discovery for creator channels, articles, show notes, and Web3 media topics.
   */
  async discoverCreatorsAndContent({
    query,
    numResults = 5,
    includeDomains,
    excludeDomains,
  } = {}) {
    const trimmed = String(query || '').trim();
    if (!trimmed) {
      const err = new Error('query is required');
      err.statusCode = 400;
      throw err;
    }

    const clampedLimit = Math.min(15, Math.max(1, Math.trunc(Number(numResults) || 5)));
    const body = {
      query: trimmed,
      type: 'auto',
      numResults: clampedLimit,
      contents: {
        highlights: true,
        text: true,
      },
    };
    if (Array.isArray(includeDomains) && includeDomains.length > 0) {
      body.includeDomains = includeDomains;
    }
    if (Array.isArray(excludeDomains) && excludeDomains.length > 0) {
      body.excludeDomains = excludeDomains;
    }

    const data = await this._postExa('/search', body);
    const rawItems = Array.isArray(data.results) ? data.results : [];
    const results = [];
    let filteredUnsafeCount = 0;

    for (const item of rawItems) {
      const urlCheck = validatePublicHttpUrl(item.url);
      if (!urlCheck.valid) {
        filteredUnsafeCount += 1;
        continue;
      }

      const highlights = Array.isArray(item.highlights)
        ? item.highlights.map((h) => truncateClean(h, 500)).filter(Boolean)
        : [];

      results.push({
        title: redactApiKeys(item.title || urlCheck.parsed.hostname),
        url: urlCheck.parsed.toString(),
        hostname: urlCheck.parsed.hostname.toLowerCase(),
        publishedDate: item.publishedDate || null,
        author: item.author || null,
        score: typeof item.score === 'number' ? item.score : null,
        highlights,
        excerpt: truncateClean(item.text || highlights.join(' '), MAX_EXCERPT_CHARS),
      });
    }

    return {
      provider: 'exa',
      query: trimmed,
      requestId: data.requestId || null,
      filteredUnsafeCount,
      results,
    };
  }

  /**
   * Scans the open web via Exa Search for unauthorized mirrors, leaked transcripts,
   * or scraped copies of paywalled SubStream creator content.
   */
  async scanCopyrightLeaks({
    title,
    transcriptExcerpt,
    creatorDomain,
    numResults = 5,
  } = {}) {
    const cleanTitle = String(title || '').trim();
    const cleanExcerpt = String(transcriptExcerpt || '').trim();

    if (!cleanTitle && !cleanExcerpt) {
      const err = new Error('Either title or transcriptExcerpt is required for copyright leak scanning');
      err.statusCode = 400;
      throw err;
    }

    const excludeDomains = [this.platformDomain];
    if (creatorDomain) {
      const normalizedDomain = String(creatorDomain)
        .trim()
        .replace(/^https?:\/\//i, '')
        .split('/')[0]
        .toLowerCase();
      if (normalizedDomain) excludeDomains.push(normalizedDomain);
    }

    const searchQuery = [
      cleanTitle ? `"${cleanTitle}"` : '',
      cleanExcerpt ? cleanExcerpt.slice(0, 280) : '',
    ]
      .filter(Boolean)
      .join(' ');

    const data = await this._postExa('/search', {
      query: searchQuery,
      type: 'auto',
      numResults: Math.min(10, Math.max(1, Math.trunc(Number(numResults) || 5))),
      excludeDomains,
      contents: {
        highlights: true,
        text: true,
      },
    });

    const rawItems = Array.isArray(data.results) ? data.results : [];
    const needleWords = (cleanExcerpt || cleanTitle)
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length >= 4);

    const potentialLeaks = [];
    for (const item of rawItems) {
      const urlCheck = validatePublicHttpUrl(item.url);
      if (!urlCheck.valid) continue;

      const combinedText = [item.title || '', ...(item.highlights || []), item.text || '']
        .join(' ')
        .toLowerCase();

      const matchedTerms = needleWords.filter((w) => combinedText.includes(w));
      const overlapRatio = needleWords.length > 0 ? matchedTerms.length / needleWords.length : 0;
      const confidence =
        overlapRatio >= 0.6 || (typeof item.score === 'number' && item.score >= 0.85)
          ? 'HIGH'
          : overlapRatio >= 0.3
          ? 'MEDIUM'
          : 'LOW';

      potentialLeaks.push({
        url: urlCheck.parsed.toString(),
        hostname: urlCheck.parsed.hostname.toLowerCase(),
        title: redactApiKeys(item.title || urlCheck.parsed.hostname),
        confidence,
        overlapRatio: Number(overlapRatio.toFixed(2)),
        requiresDmcaReview: confidence === 'HIGH' || confidence === 'MEDIUM',
        matchedExcerpt: truncateClean((item.highlights || []).join(' ') || item.text || '', 700),
      });
    }

    return {
      provider: 'exa',
      scannedTitle: cleanTitle || null,
      excludedOfficialDomains: excludeDomains,
      flaggedForDmcaReviewCount: potentialLeaks.filter((l) => l.requiresDmcaReview).length,
      potentialLeaks,
    };
  }

  /**
   * Screens a creator profile, external website, or organization name for open-web
   * adverse media, impersonation, scam reports, or sanctions signals before payouts.
   */
  async screenCreatorAdverseMedia({
    creatorName,
    profileUrl,
    walletAddress,
  } = {}) {
    const cleanName = String(creatorName || '').trim();
    if (!cleanName && !profileUrl) {
      const err = new Error('creatorName or profileUrl is required');
      err.statusCode = 400;
      throw err;
    }

    let verifiedProfileUrl = null;
    if (profileUrl) {
      const urlCheck = validatePublicHttpUrl(profileUrl);
      if (!urlCheck.valid) {
        const err = new Error(`Invalid profileUrl: ${urlCheck.reason}`);
        err.statusCode = 400;
        throw err;
      }
      verifiedProfileUrl = urlCheck.parsed;
    }

    const targetLabel = cleanName || verifiedProfileUrl.hostname;
    const tasks = [
      this._postExa('/search', {
        query: `"${targetLabel}" (fraud OR scam OR sanctions OR phishing OR impersonation OR DMCA violation)`,
        type: 'auto',
        numResults: 5,
        contents: { highlights: true },
      }),
    ];

    if (verifiedProfileUrl) {
      tasks.push(
        this._postExa('/contents', {
          urls: [verifiedProfileUrl.toString()],
          text: true,
        }).catch(() => ({ results: [] }))
      );
    }

    const [searchRes, contentsRes] = await Promise.all(tasks);
    const hits = Array.isArray(searchRes.results) ? searchRes.results : [];
    const profilePages = contentsRes && Array.isArray(contentsRes.results) ? contentsRes.results : [];

    const riskFlags = [];
    let riskScore = 0;

    if (verifiedProfileUrl && verifiedProfileUrl.protocol !== 'https:') {
      riskFlags.push('INSECURE_PROFILE_HTTP');
      riskScore += 20;
    }

    const adverseEvidence = [];
    for (const hit of hits) {
      const urlCheck = validatePublicHttpUrl(hit.url);
      if (!urlCheck.valid) continue;

      if (
        verifiedProfileUrl &&
        urlCheck.parsed.hostname.toLowerCase() === verifiedProfileUrl.hostname.toLowerCase()
      ) {
        continue;
      }

      const snippet = [hit.title || '', ...(hit.highlights || []), hit.text || ''].join(' ');
      if (/\b(scam|fraud|phishing|sanctioned|money\s+laundering|impersonat|rug\s*pull|stolen\s+content)\b/i.test(snippet)) {
        adverseEvidence.push({
          url: urlCheck.parsed.toString(),
          title: redactApiKeys(hit.title || urlCheck.parsed.hostname),
          excerpt: truncateClean(snippet, 500),
        });
      }
    }

    if (adverseEvidence.length >= 2) {
      riskFlags.push('MULTIPLE_ADVERSE_MEDIA_HITS');
      riskScore += 70;
    } else if (adverseEvidence.length === 1) {
      riskFlags.push('ADVERSE_MEDIA_MENTION');
      riskScore += 45;
    }

    if (verifiedProfileUrl && profilePages.length === 0) {
      riskFlags.push('UNVERIFIED_EXTERNAL_PROFILE');
      riskScore += 15;
    }

    const riskLevel = riskScore >= 65 ? 'HIGH' : riskScore >= 30 ? 'MEDIUM' : 'LOW';
    const recommendedAction =
      riskLevel === 'HIGH' ? 'BLOCK' : riskLevel === 'MEDIUM' ? 'MANUAL_REVIEW' : 'APPROVE';

    return {
      provider: 'exa',
      creatorName: cleanName || null,
      walletAddress: walletAddress || null,
      profileUrl: verifiedProfileUrl ? verifiedProfileUrl.toString() : null,
      riskLevel,
      riskScore: Math.min(100, riskScore),
      riskFlags,
      recommendedAction,
      adverseEvidence,
    };
  }
}

module.exports = {
  ExaWebIntelligenceService,
  redactApiKeys,
  validatePublicHttpUrl,
};
