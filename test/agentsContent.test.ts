// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { type AgentsOptions } from '../src/agents/index.js';
import { SESSION, agents, attrs, calls, named, spansOf } from './agentsHarness.js';

describe('content', () => {
  const content = {
    input: [{ role: 'user', content: 'the secret prompt' }],
    output: [{ role: 'assistant', content: 'the secret answer' }],
  };

  async function run(options: Partial<AgentsOptions>): Promise<string> {
    const a = agents(options);
    const turn = a.turn({ agent: 'tasky' });
    turn.model({ provider: 'p', model: 'm' }).end(content);
    turn.tool({ name: 't' }).end({ arguments: { q: 'secret arg' }, result: 'secret result' });
    turn.end();
    await a.flush();
    return JSON.stringify(calls[0]?.body);
  }

  it('is stripped before it leaves when captureContent is false', async () => {
    const body = await run({ captureContent: false });

    expect(body).not.toContain('secret');
    expect(body).not.toContain('gen_ai.input.messages');
    expect(body).not.toContain('gen_ai.tool.call');
  });

  it('is sent as JSON strings by default', async () => {
    await run({});

    expect(attrs(named('chat').attributes)).toMatchObject({
      'gen_ai.input.messages': JSON.stringify(content.input),
      'gen_ai.output.messages': JSON.stringify(content.output),
    });
    expect(attrs(named('execute_tool').attributes)).toMatchObject({
      'gen_ai.tool.call.arguments': '{"q":"secret arg"}',
      'gen_ai.tool.call.result': '"secret result"',
    });
  });

  it('sends nothing the caller did not pass', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    turn.model({ provider: 'p', model: 'm' }).end({ inputTokens: 1 });
    turn.tool({ name: 't' }).end();
    turn.end();
    await a.flush();

    const body = JSON.stringify(calls[0]?.body);
    expect(body).not.toContain('gen_ai.input.messages');
    expect(body).not.toContain('gen_ai.tool.call');
  });

  it('truncates what it sends and survives content that cannot be serialized', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    turn.model({ provider: 'p', model: 'm' }).end({ input: 'x'.repeat(50_000), output: circular });
    turn.end();
    await a.flush();

    const sent = attrs(named('chat').attributes);
    expect(String(sent['gen_ai.input.messages']).length).toBe(8192);
    expect(sent).not.toHaveProperty('gen_ai.output.messages');
  });
});

describe('custom attributes', () => {
  it('carries them on the span they were given to, typed for the wire', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky', attributes: { 'tasky.run_id': 'r_1', trigger: 'cron' } });
    turn.model({ provider: 'p', model: 'm', attributes: { attempt: 2, ratio: 0.5, cached: true } });
    turn.tool({ name: 't', attributes: { 'tasky.board': 'b_9' } }).end();
    turn.end();
    await a.flush();

    expect(named('invoke_agent').attributes).toEqual(
      expect.arrayContaining([
        { key: 'tasky.run_id', value: { stringValue: 'r_1' } },
        { key: 'trigger', value: { stringValue: 'cron' } },
      ]),
    );
    expect(named('chat').attributes).toEqual(
      expect.arrayContaining([
        { key: 'attempt', value: { intValue: '2' } },
        { key: 'ratio', value: { doubleValue: 0.5 } },
        { key: 'cached', value: { boolValue: true } },
      ]),
    );
    expect(attrs(named('execute_tool').attributes)).toMatchObject({ 'tasky.board': 'b_9' });
    expect(attrs(named('execute_tool').attributes)).not.toHaveProperty('tasky.run_id');
  });

  it('never lets them override what the SDK owns, and says so under debug', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const a = agents({ debug: true });
    const turn = a.turn({
      agent: 'tasky',
      sessionId: SESSION,
      attributes: {
        'gen_ai.operation.name': 'hijack',
        'gen_ai.usage.input_tokens': 999,
        'argos.session_id': 'forged',
        'argos.run.outcome': 'completed',
        'argos.custom': 'x',
        'error.type': 'forged',
        kept: 'yes',
      },
    });
    turn.end({ outcome: 'cancelled' });
    await a.flush();

    expect(attrs(named('invoke_agent').attributes)).toMatchObject({
      'gen_ai.operation.name': 'invoke_agent',
      'argos.session_id': SESSION,
      'argos.run.outcome': 'cancelled',
      kept: 'yes',
    });
    const sent = attrs(named('invoke_agent').attributes);
    for (const key of ['gen_ai.usage.input_tokens', 'argos.custom', 'error.type']) {
      expect(sent).not.toHaveProperty(key);
    }
    expect(info).toHaveBeenCalledWith(expect.stringContaining('"argos.custom" dropped: reserved'));
  });

  it('caps the count and the lengths, and drops values it cannot encode', async () => {
    const a = agents();
    const many: Record<string, string | number | boolean> = {};
    for (let i = 0; i < 40; i++) many[`k${String(i)}`] = i;
    const turn = a.turn({ agent: 'tasky', attributes: many });
    turn.tool({
      name: 't',
      attributes: {
        long: 'x'.repeat(2_000),
        ['y'.repeat(129)]: 'long key',
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        nested: {} as unknown as string,
        ok: 'fine',
      },
    });
    turn.end();
    await a.flush();

    const root = attrs(named('invoke_agent').attributes);
    expect(Object.keys(root).filter((k) => /^k\d+$/.test(k))).toHaveLength(32);
    const tool = attrs(named('execute_tool').attributes);
    expect(String(tool['long'])).toHaveLength(512);
    expect(tool).toMatchObject({ ok: 'fine' });
    for (const key of ['nan', 'inf', 'nested', 'y'.repeat(129)])
      expect(tool).not.toHaveProperty(key);
  });

  it('keeps a hostile attributes value from breaking the turn', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky', attributes: 'nope' as unknown as never });
    turn.end();
    await a.flush();

    expect(spansOf()).toHaveLength(1);
  });
});

describe('cancel reason and turn content', () => {
  it('records why a turn was cancelled, cut at 256 characters', async () => {
    const a = agents();
    a.turn({ agent: 'one' }).end({ outcome: 'cancelled', reason: 'user pressed stop' });
    a.turn({ agent: 'two' }).end({ outcome: 'cancelled', reason: 'r'.repeat(400) });
    a.turn({ agent: 'three' }).end({ outcome: 'cancelled' });
    await a.flush();

    expect(attrs(named('invoke_agent one').attributes)['argos.run.cancel_reason']).toBe(
      'user pressed stop',
    );
    expect(attrs(named('invoke_agent two').attributes)['argos.run.cancel_reason']).toHaveLength(
      256,
    );
    expect(attrs(named('invoke_agent three').attributes)).not.toHaveProperty(
      'argos.run.cancel_reason',
    );
  });

  it('ignores a reason on a turn that was not cancelled', async () => {
    const a = agents();
    a.turn({ agent: 'tasky' }).end({ reason: 'stray' });
    await a.flush();

    expect(attrs(named('invoke_agent').attributes)).not.toHaveProperty('argos.run.cancel_reason');
  });

  it('puts the turn input and output on the root, capped and gated like the rest', async () => {
    const a = agents();
    a.turn({ agent: 'tasky' }).end({ input: 'make a task', output: { id: 7 } });
    a.turn({ agent: 'big' }).end({ input: 'x'.repeat(50_000) });
    await a.flush();

    expect(attrs(named('invoke_agent tasky').attributes)).toMatchObject({
      'gen_ai.input.messages': '"make a task"',
      'gen_ai.output.messages': '{"id":7}',
    });
    expect(
      String(attrs(named('invoke_agent big').attributes)['gen_ai.input.messages']),
    ).toHaveLength(8192);
  });

  it('strips the turn content when captureContent is false', async () => {
    const a = agents({ captureContent: false });
    a.turn({ agent: 'tasky' }).end({ input: 'secret in', output: 'secret out' });
    await a.flush();

    expect(JSON.stringify(calls[0]?.body)).not.toContain('secret');
  });
});

describe('inherited provider and model', () => {
  it('uses the turn defaults and lets a call override them', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky', provider: 'anthropic', model: 'claude-x' });
    turn.model().end();
    turn.model({ model: 'claude-y' }).end();
    turn.model({ provider: 'openai', model: 'gpt-z', operation: 'embeddings' }).end();
    turn.end();
    await a.flush();

    expect(attrs(named('chat claude-x').attributes)).toMatchObject({
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-x',
    });
    expect(attrs(named('chat claude-y').attributes)).toMatchObject({
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-y',
    });
    expect(attrs(named('embeddings gpt-z').attributes)).toMatchObject({
      'gen_ai.provider.name': 'openai',
    });
  });

  it('still emits a span with an operation when nothing names a model', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    turn.model().end();
    turn.end();
    await a.flush();

    expect(named('chat').name).toBe('chat');
    expect(attrs(named('chat').attributes)).not.toHaveProperty('gen_ai.request.model');
    expect(attrs(named('chat').attributes)['gen_ai.operation.name']).toBe('chat');
  });
});

describe('tool content from run()', () => {
  it('records the arguments and the mapped result without a manual end()', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    const result = await turn.tool({ name: 'create_task' }).run(() => ({ id: 7, big: 'x' }), {
      arguments: { title: 'ship' },
      resultOf: (r) => ({ id: r.id }),
    });
    turn.end();
    await a.flush();

    expect(result).toEqual({ id: 7, big: 'x' });
    expect(attrs(named('execute_tool').attributes)).toMatchObject({
      'gen_ai.tool.call.arguments': '{"title":"ship"}',
      'gen_ai.tool.call.result': '{"id":7}',
    });
  });

  it('sends no result unless resultOf names one, and keeps the arguments on a failure', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    await turn.tool({ name: 'ok' }).run(() => 'raw', { arguments: { q: 1 } });
    await turn
      .tool({ name: 'bad' })
      .run(() => Promise.reject(new Error('nope')), { arguments: { q: 2 } })
      .catch(() => undefined);
    turn.end();
    await a.flush();

    expect(attrs(named('execute_tool ok').attributes)).not.toHaveProperty(
      'gen_ai.tool.call.result',
    );
    expect(attrs(named('execute_tool bad').attributes)).toMatchObject({
      'gen_ai.tool.call.arguments': '{"q":2}',
    });
    expect(named('execute_tool bad').status.code).toBe(2);
  });

  it('keeps a throwing resultOf from costing the caller its result, and honors captureContent', async () => {
    const a = agents({ captureContent: false });
    const turn = a.turn({ agent: 'tasky' });
    const got = await turn.tool({ name: 't' }).run(() => 'reply', {
      arguments: 'secret',
      resultOf: () => {
        throw new Error('bad mapper');
      },
    });
    turn.end();
    await a.flush();

    expect(got).toBe('reply');
    expect(JSON.stringify(calls[0]?.body)).not.toContain('secret');
  });
});

describe('steps', () => {
  it('emits a step with gen_ai.operation.name, the step name and the turn as parent', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    turn.step({ name: 'human_approval', attributes: { channel: 'slack' } }).end({
      input: 'delete 3 tasks?',
      output: 'approved',
    });
    turn.end();
    await a.flush();

    const step = named('step human_approval');
    expect(step.parentSpanId).toBe(named('invoke_agent').spanId);
    expect(step.kind).toBe(1);
    expect(attrs(step.attributes)).toMatchObject({
      'gen_ai.operation.name': 'step',
      'argos.step.name': 'human_approval',
      channel: 'slack',
      'gen_ai.input.messages': '"delete 3 tasks?"',
      'gen_ai.output.messages': '"approved"',
    });
  });

  it('nests: a step holds model, tool and step children with the right parents', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky', provider: 'anthropic', model: 'claude-x' });
    await turn.step({ name: 'subagent' }).run(async (outer) => {
      outer.model().end();
      await outer.tool({ name: 'search' }).run(() => 'r');
      await outer.step({ name: 'inner' }).run((inner) => {
        inner.tool({ name: 'deep' }).end();
      });
    });
    turn.tool({ name: 'top' }).end();
    turn.end();
    await a.flush();

    const root = named('invoke_agent').spanId;
    const outer = named('step subagent').spanId;
    const inner = named('step inner').spanId;
    expect(named('step subagent').parentSpanId).toBe(root);
    expect(named('chat').parentSpanId).toBe(outer);
    expect(named('execute_tool search').parentSpanId).toBe(outer);
    expect(named('step inner').parentSpanId).toBe(outer);
    expect(named('execute_tool deep').parentSpanId).toBe(inner);
    expect(named('execute_tool top').parentSpanId).toBe(root);
    expect(attrs(named('chat').attributes)['gen_ai.request.model']).toBe('claude-x');
    expect(spansOf()).toHaveLength(7);
    for (const span of spansOf()) {
      expect(span.attributes.some(({ key }) => key.startsWith('gen_ai.'))).toBe(true);
    }
  });

  it('fails a step that throws, leaves an abort cancelled, and rethrows untouched', async () => {
    const a = agents();
    const turn = a.turn({ agent: 'tasky' });
    const boom = new Error('retrieval down');
    await expect(
      turn.step({ name: 'retrieval' }).run(() => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    await turn
      .step({ name: 'cut' })
      .run(() => {
        throw new DOMException('cut', 'AbortError');
      })
      .catch(() => undefined);
    turn.end();
    await a.flush();

    expect(named('step retrieval').status).toEqual({ code: 2, message: 'retrieval down' });
    expect(named('step cut').status.code).toBe(0);
  });

  it('closes a step left open with the turn, and strips its content like the rest', async () => {
    const a = agents({ captureContent: false });
    const turn = a.turn({ agent: 'tasky' });
    const step = turn.step({ name: 'wait' });
    turn.end();
    step.end({ input: 'secret' });
    await a.flush();

    expect(spansOf()).toHaveLength(2);
    expect(JSON.stringify(calls[0]?.body)).not.toContain('secret');
  });
});
