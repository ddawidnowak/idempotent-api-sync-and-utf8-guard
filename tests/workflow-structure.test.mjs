import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { verifyXmlUtf8Invariants } from '../src/utf8-xml-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');
const WORKFLOW_PATH = join(REPO_ROOT, 'workflows/idempotent-sync-template.json');

const workflowRaw = readFileSync(WORKFLOW_PATH, 'utf8');
const workflow = JSON.parse(workflowRaw);

const nodesByName = new Map(workflow.nodes.map((node) => [node.name, node]));
const executableNodes = workflow.nodes.filter((n) => n.type !== 'n8n-nodes-base.stickyNote');
const stickyNotes = workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.stickyNote');
const httpNodes = workflow.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');

describe('n8n Workflow Structural & Best-Practice Compliance', () => {
  it('defines verb-first workflow name, multi-sentence description, and explicit UTC timezone', () => {
    assert.match(workflow.name, /^[A-Z][a-z]+\s+/);
    assert.ok(typeof workflow.description === 'string' && workflow.description.length >= 80);
    assert.ok(
      workflow.description.split('.').filter((s) => s.trim().length > 0).length >= 2,
      'Workflow description must capture both what and why (>= 2 sentences)',
    );
    assert.equal(workflow.settings.timezone, 'UTC');
    assert.equal(workflow.settings.executionOrder, 'v1');
    assert.equal(workflow.active, false, 'Clean-room template must ship inactive by default');
  });

  it('uses descriptive non-generic node names across all nodes', () => {
    const genericNameRe = /^(HTTP Request|Set|Code|IF|Switch|Wait|NoOp|SplitInBatches|Split Out|Webhook|Schedule Trigger)\d*$/i;
    for (const node of workflow.nodes) {
      assert.ok(node.name && node.name.trim().length > 0);
      assert.doesNotMatch(
        node.name,
        genericNameRe,
        `Node "${node.name}" uses a generic default name`,
      );
    }
  });

  it('contains zero hardcoded secrets, zero Authorization header parameters, and zero $env references', () => {
    assert.doesNotMatch(workflowRaw, /Bearer\s+[A-Za-z0-9._-]{8,}/i);
    assert.doesNotMatch(workflowRaw, /sk-[A-Za-z0-9]{12,}/i);
    assert.doesNotMatch(workflowRaw, /ghp_[A-Za-z0-9]{20,}/i);
    assert.doesNotMatch(workflowRaw, /\$env\./, '$env. expressions throw at runtime in n8n');

    for (const node of httpNodes) {
      const headers = node.parameters?.headerParameters?.parameters ?? [];
      for (const h of headers) {
        assert.notEqual(
          String(h.name).toLowerCase(),
          'authorization',
          `HTTP node "${node.name}" must not mix Authorization headerParameters with httpBearerAuth`,
        );
      }
    }
  });

  it('uses only synthetic RFC 2606 api.example.invalid endpoints in HTTP Request nodes', () => {
    assert.ok(httpNodes.length >= 6);
    for (const node of httpNodes) {
      assert.match(
        String(node.parameters.url),
        /^=?https:\/\/api\.example\.invalid\/v1\//,
        `HTTP node "${node.name}" must target synthetic https://api.example.invalid/v1/...`,
      );
    }
  });

  it('configures credential binding, retryOnFail, timeout, and wired error outputs on EVERY HTTP Request node', () => {
    for (const node of httpNodes) {
      assert.equal(node.parameters.authentication, 'genericCredentialType');
      assert.equal(node.parameters.genericAuthType, 'httpBearerAuth');
      assert.ok(
        node.credentials?.httpBearerAuth?.name,
        `HTTP node "${node.name}" missing httpBearerAuth credential binding`,
      );
      assert.equal(node.retryOnFail, true, `HTTP node "${node.name}" missing retryOnFail`);
      assert.ok(node.maxTries >= 2 && node.maxTries <= 5);
      assert.ok(node.waitBetweenTries > 0 && node.waitBetweenTries <= 5000);
      assert.ok(
        node.parameters.options?.timeout > 0 && node.parameters.options.timeout <= 30000,
        `HTTP node "${node.name}" must set explicit options.timeout`,
      );
      assert.equal(
        node.onError,
        'continueErrorOutput',
        `HTTP node "${node.name}" must set onError="continueErrorOutput"`,
      );

      const conns = workflow.connections[node.name]?.main;
      assert.ok(Array.isArray(conns) && conns.length >= 2, `Missing main[1] on "${node.name}"`);
      assert.ok(
        conns[1].length >= 1,
        `Error output main[1] on "${node.name}" is unwired (silent failure trap)`,
      );
    }
  });

  it('ensures every connection source and target references an existing node with no dangling edges', () => {
    for (const [sourceName, edgeGroups] of Object.entries(workflow.connections)) {
      assert.ok(nodesByName.has(sourceName), `Connection source "${sourceName}" not found`);
      for (const branch of edgeGroups.main ?? []) {
        for (const edge of branch) {
          assert.ok(
            nodesByName.has(edge.node),
            `Connection target "${edge.node}" from "${sourceName}" not found`,
          );
        }
      }
    }
  });

  it('ensures every node with main[1] wired is either SplitInBatches or sets onError=continueErrorOutput', () => {
    for (const [sourceName, edgeGroups] of Object.entries(workflow.connections)) {
      const node = nodesByName.get(sourceName);
      if (node.type === 'n8n-nodes-base.switch' || node.type === 'n8n-nodes-base.splitInBatches') {
        continue;
      }
      if ((edgeGroups.main?.length ?? 0) > 1 && edgeGroups.main[1].length > 0) {
        assert.equal(
          node.onError,
          'continueErrorOutput',
          `Node "${sourceName}" wires main[1] without onError="continueErrorOutput"`,
        );
      }
    }
  });

  it('configures Switch node with named outputs and explicit extra fallback output', () => {
    const switchNode = executableNodes.find((n) => n.type === 'n8n-nodes-base.switch');
    assert.ok(switchNode, 'Expected Switch node for HTTP status routing');
    assert.equal(switchNode.parameters.mode, 'rules');

    const rules = switchNode.parameters.rules?.values ?? [];
    assert.equal(rules.length, 3);
    for (const rule of rules) {
      assert.equal(rule.renameOutput, true);
      assert.ok(typeof rule.outputKey === 'string' && rule.outputKey.length > 0);
      assert.equal(
        rule.conditions?.options?.version,
        2,
        `Switch v3.2 rule "${rule.outputKey}" must declare conditions.options.version = 2`,
      );
    }

    assert.equal(switchNode.parameters.options?.fallbackOutput, 'extra');
    assert.ok(switchNode.parameters.options?.renameFallbackOutput);

    const switchBranches = workflow.connections[switchNode.name]?.main ?? [];
    assert.equal(switchBranches.length, 4, '3 named rules + 1 fallback output must all be wired');
    for (let i = 0; i < 4; i += 1) {
      assert.ok(switchBranches[i].length >= 1, `Switch output index ${i} is unwired`);
    }
  });

  it('wires Loop Over Items correctly: batchSize=1, main[0]=done (executeOnce summary), main[1]=loop with feedback edge', () => {
    const loopNode = executableNodes.find((n) => n.type === 'n8n-nodes-base.splitInBatches');
    assert.ok(loopNode, 'Expected Loop Over Items (splitInBatches) node');
    assert.equal(loopNode.parameters.batchSize, 1);
    assert.equal(loopNode.parameters.options?.reset, false);

    const loopBranches = workflow.connections[loopNode.name]?.main ?? [];
    assert.equal(loopBranches.length, 2);

    const doneTargetName = loopBranches[0][0]?.node;
    const loopBodyTargetName = loopBranches[1][0]?.node;
    assert.equal(doneTargetName, 'Summarize sync batch');
    assert.equal(loopBodyTargetName, 'Acquire fencing lock');

    // Done summary node aggregates $input.all(), so executeOnce: true is mandatory.
    const summaryNode = nodesByName.get(doneTargetName);
    assert.equal(summaryNode.executeOnce, true);
    assert.equal(summaryNode.parameters.includeOtherFields, false);

    // Feedback edge back into loopNode must exist.
    const hasFeedbackEdge = Object.entries(workflow.connections).some(([, groups]) =>
      (groups.main ?? []).some((branch) => branch.some((edge) => edge.node === loopNode.name)),
    );
    assert.equal(hasFeedbackEdge, true, 'Loop Over Items must receive a feedback edge');

    const paceTargets = workflow.connections['Pace next item']?.main?.[0] ?? [];
    assert.ok(paceTargets.some((edge) => edge.node === loopNode.name));
  });

  it('avoids Set-node antipatterns and DateTime nodes', () => {
    const dateTimeNodes = executableNodes.filter((n) => n.type === 'n8n-nodes-base.dateTime');
    assert.equal(dateTimeNodes.length, 0, 'Use Luxon expressions instead of DateTime nodes');

    const setNodes = executableNodes.filter((n) => n.type === 'n8n-nodes-base.set');
    // Only the terminal Summarize sync batch Set node (includeOtherFields=false + executeOnce=true) is allowed.
    assert.equal(setNodes.length, 1);
    assert.equal(setNodes[0].name, 'Summarize sync batch');
    assert.equal(setNodes[0].executeOnce, true);
    assert.equal(setNodes[0].parameters.includeOtherFields, false);
  });

  it('justifies the single Code node with notes, runOnceForAllItems mode, and zero disallowed helpers', () => {
    const codeNodes = executableNodes.filter((n) => n.type === 'n8n-nodes-base.code');
    assert.equal(codeNodes.length, 1);
    const codeNode = codeNodes[0];
    assert.equal(codeNode.parameters.mode, 'runOnceForAllItems');
    assert.ok(typeof codeNode.notes === 'string' && codeNode.notes.length > 20);
    assert.doesNotMatch(codeNode.parameters.jsCode, /require\s*\(\s*['"]crypto['"]\s*\)/);
    assert.doesNotMatch(codeNode.parameters.jsCode, /this\.helpers\.httpRequest/);
    assert.match(codeNode.parameters.jsCode, /Buffer\.byteLength/);
  });

  it('executes the embedded n8n Code node JS cleanly using loop branchIndex=1 and $input', () => {
    const codeNode = executableNodes.find((n) => n.type === 'n8n-nodes-base.code');
    const runner = new Function('$', '$input', 'Buffer', codeNode.parameters.jsCode);
    let queriedLoopBranchIndex = null;

    const mockSelector = (nodeName) => {
      if (nodeName === 'Loop over records 1-by-1') {
        return {
          all: (branchIndex = 0) => {
            queriedLoopBranchIndex = branchIndex;
            if (branchIndex !== 1) {
              return [];
            }
            return [
              {
                json: {
                  externalId: 'CNT-2026-999',
                  amount: 1250,
                  currency: 'PLN',
                  description:
                    'Acme Corp Sp. z o.o. — Załącznik & faktura <PILNE> "zażółć gęślą jaźń" ąćęłńóśźżĄĆĘŁŃÓŚŹŻ: rozliczenie usług doradczych Q2/2026',
                },
              },
            ];
          },
        };
      }
      throw new Error(`Unexpected node selector: ${nodeName}`);
    };

    const mockInput = {
      all: () => [{ json: { fencingToken: 42 } }],
    };

    const output = runner(mockSelector, mockInput, Buffer);
    assert.equal(
      queriedLoopBranchIndex,
      1,
      'Code node must read splitInBatches v3 loop branch via .all(1), not default done branch .all(0)',
    );
    assert.equal(output.length, 1);
    assert.equal(output[0].json.externalId, 'CNT-2026-999');
    assert.equal(output[0].json.fencingToken, 42);
    assert.equal(output[0].json.idempotencyKey, 'acme-sync-CNT-2026-999');
    assert.equal(output[0].json.truncated, true);
    assert.ok(output[0].json.byteLength <= 140);
    assert.ok(output[0].json.charLength <= 140);
    assert.equal(verifyXmlUtf8Invariants(output[0].json.descriptionXml).ok, true);
  });

  it('includes semantic sticky notes with valid non-zero 16px-aligned positions and zero pairwise overlap', () => {
    assert.ok(stickyNotes.length >= 3);
    for (const note of stickyNotes) {
      assert.match(note.parameters.content, /^###\s+/);
      assert.ok([3, 4, 5, 7].includes(note.parameters.color));
      const [x, y] = note.position;
      assert.notDeepEqual([x, y], [0, 0], `Sticky "${note.name}" must not sit at [0, 0]`);
      assert.equal(x % 16, 0, `Sticky "${note.name}" x must align to 16px grid`);
      assert.equal(y % 16, 0, `Sticky "${note.name}" y must align to 16px grid`);
    }

    for (let i = 0; i < stickyNotes.length; i += 1) {
      const a = stickyNotes[i];
      const ax1 = a.position[0];
      const ay1 = a.position[1];
      const ax2 = ax1 + a.parameters.width;
      const ay2 = ay1 + a.parameters.height;

      for (let j = i + 1; j < stickyNotes.length; j += 1) {
        const b = stickyNotes[j];
        const bx1 = b.position[0];
        const by1 = b.position[1];
        const bx2 = bx1 + b.parameters.width;
        const by2 = by1 + b.parameters.height;

        const overlaps = ax1 < bx2 && ax2 > bx1 && ay1 < by2 && ay2 > by1;
        assert.equal(
          overlaps,
          false,
          `Sticky notes "${a.name}" and "${b.name}" overlap on canvas`,
        );
      }
    }
  });
});
