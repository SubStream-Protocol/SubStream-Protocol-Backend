const {
  ExaWebIntelligenceService,
  redactApiKeys,
  validatePublicHttpUrl,
} = require('./src/services/exaWebIntelligenceService');

describe('ExaWebIntelligenceService (Open-Web Discovery, Copyright Leak Scan & Creator KYB)', () => {
  it('validates public HTTP/HTTPS URLs and blocks SSRF / private hosts', () => {
    expect(validatePublicHttpUrl('https://substream-protocol.com/creators/alice').valid).toBe(true);
    expect(validatePublicHttpUrl('http://169.254.169.254/latest/meta-data/').valid).toBe(false);
    expect(validatePublicHttpUrl('http://127.0.0.1:6379/').valid).toBe(false);
    expect(validatePublicHttpUrl('http://192.168.1.10/admin').valid).toBe(false);
    expect(validatePublicHttpUrl('file:///etc/passwd').valid).toBe(false);
  });

  it('redacts EXA_API_KEY, x-api-key headers, and Bearer tokens', () => {
    const raw = 'Error: EXA_API_KEY=exa_secret_123 x-api-key: exa_secret_456 Authorization: Bearer jwt_tok_789';
    const sanitized = redactApiKeys(raw);
    expect(sanitized).not.toContain('exa_secret_123');
    expect(sanitized).not.toContain('exa_secret_456');
    expect(sanitized).not.toContain('jwt_tok_789');
    expect(sanitized).toContain('[REDACTED_API_KEY]');
    expect(sanitized).toContain('[REDACTED_TOKEN]');
  });

  it('discovers creator channels and filters unsafe SSRF URLs from Exa search results', async () => {
    let capturedHeaders;
    let capturedPayload;

    const mockFetch = async (_url, init) => {
      capturedHeaders = init.headers;
      capturedPayload = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          requestId: 'exa-req-001',
          results: [
            {
              title: 'Soroban Creator Economy Deep Dive',
              url: 'https://creators.example.org/soroban-streaming',
              score: 0.94,
              highlights: ['Pay-per-second creator monetization on Stellar Soroban.'],
              text: 'Detailed breakdown of streaming creator subscriptions.',
            },
            {
              title: 'Malicious Metadata Redirect',
              url: 'http://169.254.169.254/latest/meta-data',
              highlights: ['Should be dropped'],
            },
          ],
        }),
      };
    };

    const service = new ExaWebIntelligenceService({
      apiKey: 'exa_test_key',
      fetchImpl: mockFetch,
    });

    const out = await service.discoverCreatorsAndContent({
      query: 'Soroban pay-per-second creator streaming',
      numResults: 5,
    });

    expect(capturedHeaders['x-api-key']).toBe('exa_test_key');
    expect(capturedPayload.type).toBe('auto');
    expect(out.provider).toBe('exa');
    expect(out.filteredUnsafeCount).toBe(1);
    expect(out.results).toHaveLength(1);
    expect(out.results[0].hostname).toBe('creators.example.org');
  });

  it('scans open web for leaked paywalled transcripts while excluding official domains', async () => {
    let capturedPayload;

    const mockFetch = async (_url, init) => {
      capturedPayload = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          requestId: 'exa-leak-002',
          results: [
            {
              title: 'Leaked Full Transcript: Zero-Knowledge Audio Watermarking Masterclass',
              url: 'https://pirate-mirror.example.net/leaks/zk-audio-masterclass',
              score: 0.92,
              highlights: [
                'Zero-Knowledge Audio Watermarking Masterclass exclusive subscriber transcript perceptual hash.',
              ],
            },
          ],
        }),
      };
    };

    const service = new ExaWebIntelligenceService({
      apiKey: 'exa_test_key',
      platformDomain: 'substream-protocol.com',
      fetchImpl: mockFetch,
    });

    const scan = await service.scanCopyrightLeaks({
      title: 'Zero-Knowledge Audio Watermarking Masterclass',
      transcriptExcerpt: 'exclusive subscriber transcript perceptual hash',
      creatorDomain: 'https://alice.studio/posts',
    });

    expect(capturedPayload.excludeDomains).toEqual(['substream-protocol.com', 'alice.studio']);
    expect(scan.flaggedForDmcaReviewCount).toBe(1);
    expect(scan.potentialLeaks[0].confidence).toBe('HIGH');
    expect(scan.potentialLeaks[0].requiresDmcaReview).toBe(true);
  });

  it('screens creators for adverse media and distinguishes high-risk scam hits from clean profiles', async () => {
    const adverseFetch = async (url) => {
      if (String(url).endsWith('/contents')) {
        return { ok: true, status: 200, json: async () => ({ results: [] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [
            {
              url: 'https://watchdog.example.org/alerts/fake-creator',
              title: 'Fraud & Impersonation Alert',
              highlights: ['Confirmed phishing scam and stolen content operation impersonating studio creators.'],
            },
            {
              url: 'https://compliance.example.org/reports/fake-creator',
              title: 'Sanctioned Wallet Report',
              highlights: ['Linked to sanctioned money laundering cluster.'],
            },
          ],
        }),
      };
    };

    const service = new ExaWebIntelligenceService({
      apiKey: 'exa_test_key',
      fetchImpl: adverseFetch,
    });

    const risky = await service.screenCreatorAdverseMedia({
      creatorName: 'Rogue Impersonator',
      profileUrl: 'http://rogue-creator.example.biz',
      walletAddress: 'GABC1234567890',
    });

    expect(risky.riskLevel).toBe('HIGH');
    expect(risky.recommendedAction).toBe('BLOCK');
    expect(risky.riskFlags).toContain('INSECURE_PROFILE_HTTP');
    expect(risky.riskFlags).toContain('MULTIPLE_ADVERSE_MEDIA_HITS');
  });

  it('retries transient HTTP 503 failures with exponential backoff before succeeding', async () => {
    let calls = 0;
    const flakyFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          statusText: 'Service Unavailable',
          text: async () => 'Upstream temporarily unavailable',
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ requestId: 'exa-retry-ok', results: [] }),
      };
    };

    const service = new ExaWebIntelligenceService({
      apiKey: 'exa_test_key',
      fetchImpl: flakyFetch,
      maxRetries: 2,
    });

    const res = await service.discoverCreatorsAndContent({ query: 'stellar creators' });
    expect(calls).toBe(2);
    expect(res.requestId).toBe('exa-retry-ok');
  });
});
