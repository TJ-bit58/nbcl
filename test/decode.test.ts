import { describe, expect, it } from 'vitest';
import {
  cleanValue,
  decodeModelId,
  extractLoopbackPort,
  isNativeModelId,
  isOfficialProviderName,
  isOfficialUrl,
  parseModelDescription,
  sanitizeUrl,
} from '../packages/adapters/src/decode.js';

describe('ccs-* aggregation decoder and zero-secret metadata helpers (pure boundary unit tests)', () => {
  describe('cleanValue (empty-string tombstone normalization)', () => {
    it('treats empty, whitespace-only, and non-string values as undefined', () => {
      expect(cleanValue('')).toBeUndefined();
      expect(cleanValue('   \t\n  ')).toBeUndefined();
      expect(cleanValue(undefined)).toBeUndefined();
      expect(cleanValue(null)).toBeUndefined();
      expect(cleanValue(42)).toBeUndefined();
      expect(cleanValue('  deepseek-v4-pro  ')).toBe('deepseek-v4-pro');
    });
  });

  describe('decodeModelId', () => {
    it('decodes Claude Code CC Switch aggregation format ccs-claude-<key>--<model>[1m]', () => {
      expect(decodeModelId('ccs-claude-deepseek--deepseek-v4-pro[1m]')).toEqual({
        raw: 'ccs-claude-deepseek--deepseek-v4-pro[1m]',
        canonical: 'deepseek-v4-pro',
        providerKey: 'deepseek',
        contextSuffix: '1m',
        viaAggregation: true,
        hostPrefix: 'claude',
      });

      expect(decodeModelId('ccs-claude-opencode_go-1--deepseek-v4.1-flash')).toEqual({
        raw: 'ccs-claude-opencode_go-1--deepseek-v4.1-flash',
        canonical: 'deepseek-v4.1-flash',
        providerKey: 'opencode_go-1',
        contextSuffix: undefined,
        viaAggregation: true,
        hostPrefix: 'claude',
      });

      // Model name itself containing "--" splits on the first "--" separator
      expect(decodeModelId('ccs-claude-relay--vendor--model-x[200k]')).toEqual({
        raw: 'ccs-claude-relay--vendor--model-x[200k]',
        canonical: 'vendor--model-x',
        providerKey: 'relay',
        contextSuffix: '200k',
        viaAggregation: true,
        hostPrefix: 'claude',
      });
    });

    it('decodes Codex CLI CC Switch aggregation format ccs-<key>/<model>', () => {
      expect(decodeModelId('ccs-codex-deepseek/deepseek-v4-pro')).toEqual({
        raw: 'ccs-codex-deepseek/deepseek-v4-pro',
        canonical: 'deepseek-v4-pro',
        providerKey: 'codex-deepseek',
        contextSuffix: undefined,
        viaAggregation: true,
        hostPrefix: undefined,
      });

      // Preserves upstream slash-scoped model IDs (e.g. OpenRouter style)
      expect(decodeModelId('ccs-openrouter/deepseek/deepseek-r1')).toEqual({
        raw: 'ccs-openrouter/deepseek/deepseek-r1',
        canonical: 'deepseek/deepseek-r1',
        providerKey: 'openrouter',
        contextSuffix: undefined,
        viaAggregation: true,
        hostPrefix: undefined,
      });

      // Codex aggregation calling DSflash variants & relay-hosted gpt-6
      expect(decodeModelId('ccs-opencode/deepseek-v4.1-flash')).toMatchObject({
        canonical: 'deepseek-v4.1-flash',
        providerKey: 'opencode',
        viaAggregation: true,
      });
      expect(decodeModelId('ccs-opencode/deepseek-flash')).toMatchObject({
        canonical: 'deepseek-flash',
        providerKey: 'opencode',
        viaAggregation: true,
      });
      expect(decodeModelId('ccs-opencode/DSflash')).toMatchObject({
        canonical: 'DSflash',
        providerKey: 'opencode',
        viaAggregation: true,
      });
      expect(decodeModelId('ccs-myrelay/gpt-6')).toMatchObject({
        canonical: 'gpt-6',
        providerKey: 'myrelay',
        viaAggregation: true,
      });
    });

    it('handles plain model IDs, trailing context suffixes, tombstones, and malformed prefixes safely', () => {
      expect(decodeModelId('deepseek-v4-pro')).toEqual({
        raw: 'deepseek-v4-pro',
        canonical: 'deepseek-v4-pro',
        providerKey: undefined,
        contextSuffix: undefined,
        viaAggregation: false,
        hostPrefix: undefined,
      });

      expect(decodeModelId('claude-sonnet-4-6[1m]')).toEqual({
        raw: 'claude-sonnet-4-6[1m]',
        canonical: 'claude-sonnet-4-6',
        providerKey: undefined,
        contextSuffix: '1m',
        viaAggregation: false,
        hostPrefix: undefined,
      });

      // Empty string tombstone ""
      expect(decodeModelId('')).toEqual({
        raw: undefined,
        canonical: undefined,
        providerKey: undefined,
        contextSuffix: undefined,
        viaAggregation: false,
        hostPrefix: undefined,
      });

      // Malformed aggregation prefixes with empty model portion
      expect(decodeModelId('ccs-claude-deepseek--').canonical).toBeUndefined();
      expect(decodeModelId('ccs-deepseek/').canonical).toBeUndefined();
      expect(decodeModelId('ccs-claude-deepseek--[1m]').canonical).toBeUndefined();
    });
  });

  describe('parseModelDescription', () => {
    it('extracts provider name and upstream model from CC Switch description strings', () => {
      expect(parseModelDescription('DeepSeek · deepseek-v4-pro')).toEqual({
        providerName: 'DeepSeek',
        model: 'deepseek-v4-pro',
      });
      expect(parseModelDescription('OpenCode Go · deepseek-v4.1-flash · 1M')).toEqual({
        providerName: 'OpenCode Go',
        model: 'deepseek-v4.1-flash',
      });
      expect(parseModelDescription('')).toBeUndefined();
      expect(parseModelDescription('plain-no-separator')).toBeUndefined();
    });
  });

  describe('URL sanitization, loopback port extraction, and official/native checks', () => {
    it('strips userinfo, query params, and fragments from URLs', () => {
      expect(sanitizeUrl('https://user:secret@relay.example.com:8443/v1/messages?api_key=sk-123#frag')).toBe(
        'https://relay.example.com:8443/v1/messages',
      );
      expect(sanitizeUrl('http://127.0.0.1:15721/v1')).toBe('http://127.0.0.1:15721/v1');
      expect(sanitizeUrl('')).toBeUndefined();
      expect(sanitizeUrl('not a url')).toBeUndefined();
    });

    it('extracts loopback port only for localhost/127.0.0.1/::1 URLs', () => {
      expect(extractLoopbackPort('http://127.0.0.1:15721/v1')).toBe(15721);
      expect(extractLoopbackPort('http://localhost:19999')).toBe(19999);
      expect(extractLoopbackPort('https://api.deepseek.com/anthropic')).toBeUndefined();
      expect(extractLoopbackPort('')).toBeUndefined();
    });

    it('distinguishes official host URLs and native model IDs accurately', () => {
      expect(isOfficialUrl('claude', 'https://api.anthropic.com')).toBe(true);
      expect(isOfficialUrl('claude', 'https://api.deepseek.com/anthropic')).toBe(false);
      expect(isOfficialUrl('claude', 'http://127.0.0.1:15721')).toBe(false);
      expect(isOfficialUrl('codex', 'https://api.openai.com/v1')).toBe(true);
      expect(isOfficialUrl('codex', 'https://chatgpt.com/backend-api/codex')).toBe(true);
      expect(isOfficialUrl('codex', 'https://opencode.ai/inference/go')).toBe(false);

      expect(isNativeModelId('claude', 'claude-sonnet-4-6')).toBe(true);
      expect(isNativeModelId('claude', 'opus')).toBe(true);
      expect(isNativeModelId('claude', 'deepseek-v4-pro')).toBe(false);
      expect(isNativeModelId('codex', 'gpt-5.5')).toBe(true);
      expect(isNativeModelId('codex', 'gpt-6')).toBe(true);
      expect(isNativeModelId('codex', 'gpt-6.2-sol')).toBe(true);
      expect(isNativeModelId('codex', 'o3-mini')).toBe(true);
      expect(isNativeModelId('codex', 'codex-mini-latest')).toBe(true);
      expect(isNativeModelId('codex', 'deepseek-v4-pro')).toBe(false);

      // Official provider names accept space, hyphen, and underscore separators (e.g. CC Switch live-state.json)
      expect(isOfficialProviderName('codex', 'codex-official')).toBe(true);
      expect(isOfficialProviderName('codex', 'codex_official')).toBe(true);
      expect(isOfficialProviderName('codex', 'Codex Official')).toBe(true);
      expect(isOfficialProviderName('codex', 'openai-official')).toBe(true);
      expect(isOfficialProviderName('codex', 'deepseek-official')).toBe(false);
      expect(isOfficialProviderName('codex', 'codex-relay')).toBe(false);
      expect(isOfficialProviderName('claude', 'claude-official')).toBe(true);
      expect(isOfficialProviderName('claude', 'claude-code')).toBe(true);
      expect(isOfficialProviderName('claude', 'anthropic-official')).toBe(true);
      expect(isOfficialProviderName('claude', 'opencode-go')).toBe(false);
    });
  });
});
