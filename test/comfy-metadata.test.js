'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseComfy,
  analyzeComfyGraph,
  convertComfyUiWorkflow
} = require('../lib/comfy-metadata');

test('Slice 1: parseComfy returns null for non-ComfyUI inputs and safely handles loose JSON NaN/Infinity without corrupting prompt strings', () => {
  assert.equal(parseComfy('', ''), null);
  assert.equal(parseComfy(null, undefined), null);
  assert.equal(parseComfy('not json', 'also not json'), null);
  assert.equal(parseComfy('{"foo": 1}', '{"bar": 2}'), null);
  assert.equal(parseComfy('[]', '[]'), null);

  const loosePromptJson = `{
    "1": { "class_type": "CLIPTextEncode", "inputs": { "text": "girl holding NaN sign, value: NaN, Infinity" } },
    "2": { "class_type": "CLIPTextEncode", "inputs": { "text": "blurry, -Infinity" } },
    "3": { "class_type": "CheckpointLoaderSimple", "inputs": { "ckpt_name": "models/checkpoints/hassakuXLIllustrious_v21.safetensors" } },
    "4": { "class_type": "KSampler", "inputs": { "model": ["3", 0], "positive": ["1", 0], "negative": ["2", 0], "steps": 28, "cfg": NaN, "seed": 42, "sampler_name": "euler", "scheduler": "normal", "denoise": Infinity, "extra": -Infinity } }
  }`;
  const workflowObj = { nodes: [{ id: 1, type: 'KSampler' }], links: [] };

  const res = parseComfy(workflowObj, loosePromptJson);
  assert.ok(res);
  assert.equal(res.format, 'ComfyUI');
  assert.equal(res.positive, 'girl holding NaN sign, value: NaN, Infinity');
  assert.equal(res.negative, 'blurry, -Infinity');
  assert.equal(res.model, 'hassakuXLIllustrious_v21');
  assert.equal(res.modelFamily, 'Illustrious');
  assert.deepEqual(Object.keys(res.params).slice(0, 2), ['Model', 'Model family']);
  assert.equal(res.params.Model, 'hassakuXLIllustrious_v21');
  assert.equal(res.params['Model family'], 'Illustrious');
  assert.equal(res.params.Steps, '28');
  assert.equal(res.params['CFG scale'], undefined);
  assert.equal(res.params.Denoise, undefined);
  assert.equal(res.params.Seed, '42');
  assert.deepEqual(res.workflow, workflowObj);

  // Also accepts pre-parsed prompt object when workflow is omitted
  const preParsedPrompt = {
    1: { class_type: 'CLIPTextEncode', inputs: { text: 'cat' } },
    2: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'SDXL.safetensors' } },
    3: { class_type: 'KSampler', inputs: { model: ['2', 0], positive: ['1', 0], steps: 20 } }
  };
  const fromObj = parseComfy(null, preParsedPrompt);
  assert.equal(fromObj.model, 'SDXL');
  assert.equal(fromObj.modelFamily, 'SDXL');
  assert.deepEqual(Object.keys(fromObj.params), ['Model', 'Steps']);
  assert.deepEqual(fromObj.workflow, preParsedPrompt);
});

test('Slice 2: analyzeComfyGraph ranks primary sampler above refine/dangling samplers and traces modern loaders, switches, pipes, and TensorArt', () => {
  // 1) Primary vs secondary (+2/+1) vs dangling (+10), through CFGGuider -> LoraLoaderModelOnly -> QwenImage21Cache -> UNETLoader
  const qwenGraph = {
    // Dangling sampler at node 1 (not reachable from SaveImage) -> rank +10
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'unused_model.safetensors' } },
    2: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['3', 0], steps: 10 } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'unused prompt' } },
    // Main generation path -> reachable from SaveImage (node 15)
    5: { class_type: 'UNETLoader', inputs: { unet_name: 'models/unet/krea2/turbo.safetensors' } },
    6: { class_type: 'LoraLoaderModelOnly', inputs: { model: ['5', 0], lora_name: 'detail.safetensors', strength_model: 0.8 } },
    7: { class_type: 'QwenImage21Cache', inputs: { model: ['6', 0], threshold: 0.1 } },
    8: { class_type: 'CLIPTextEncode', inputs: { text: 'main positive' } },
    9: { class_type: 'CLIPTextEncode', inputs: { text: 'main negative' } },
    10: { class_type: 'CFGGuider', inputs: { model: ['7', 0], positive: ['8', 0], negative: ['9', 0], cfg: 4 } },
    // Primary SamplerCustomAdvanced (node 12) vs refine KSampler (node 11 with lower ID! but denoise 0.4 -> +1)
    11: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['8', 0], denoise: 0.4, steps: 8 } },
    12: { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['10', 0], latent_image: ['13', 0] } },
    13: { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024 } },
    14: { class_type: 'VAEDecode', inputs: { samples: ['12', 0] } },
    15: { class_type: 'SaveImage', inputs: { images: ['14', 0] } }
  };
  const qwenRes = analyzeComfyGraph(qwenGraph);
  assert.equal(qwenRes.model, 'krea2/turbo');
  assert.equal(qwenRes.positive, 'main positive');
  assert.equal(qwenRes.negative, 'main negative');

  // 2) Switch (boolean false -> on_false) + 1-hop upstream string node + TensorArt tams_ckpt_name override
  const switchGraph = {
    1: { class_type: 'PrimitiveString', inputs: { value: 'models/diffusion_models/flux1-dev.safetensors' } },
    2: { class_type: 'UNETLoader', inputs: { unet_name: ['1', 0] } },
    3: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'EMS-998877-EMS', tams_ckpt_name: 'checkpoints/noobaiXL_v11.safetensors' } },
    4: { class_type: 'IfElseNode', inputs: { boolean: false, on_true: ['2', 0], on_false: ['3', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: 'switch prompt' } },
    6: { class_type: 'KSampler', inputs: { model: ['4', 0], positive: ['5', 0], steps: 20 } }
  };
  const switchRes = analyzeComfyGraph(switchGraph);
  assert.equal(switchRes.model, 'noobaiXL_v11');

  // 3) Pipe sampler chain
  const pipeGraph = {
    1: { class_type: 'DiffusionModelLoader', inputs: { diffusion_model: 'Qwen-Image-2.1.gguf' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'pipe prompt' } },
    3: { class_type: 'ToBasicPipe', inputs: { model: ['1', 0], positive: ['2', 0] } },
    4: { class_type: 'ImpactKSamplerBasicPipe', inputs: { basic_pipe: ['3', 0], steps: 25 } }
  };
  const pipeRes = analyzeComfyGraph(pipeGraph);
  assert.equal(pipeRes.model, 'Qwen-Image-2.1');
  assert.equal(pipeRes.positive, 'pipe prompt');

  // 4) Same-rank samplers: skip non-generative model (SeedVR2) and choose generative sampler; pure upscale leaves model empty
  const mixedRankGraph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'SeedVR2_3B.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'upscale prompt' } },
    3: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], steps: 10 } },
    4: { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo.safetensors' } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: 'gen prompt' } },
    6: { class_type: 'KSampler', inputs: { model: ['4', 0], positive: ['5', 0], steps: 20 } }
  };
  const mixedRes = analyzeComfyGraph(mixedRankGraph);
  assert.equal(mixedRes.model, 'z_image_turbo');
  assert.equal(mixedRes.positive, 'gen prompt');

  const pureUpscaleGraph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'RealESRGAN_x4plus.pth' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'upscale only' } },
    3: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], steps: 4 } }
  };
  const upscaleRes = analyzeComfyGraph(pureUpscaleGraph);
  assert.equal(upscaleRes.model, '');
  assert.equal(upscaleRes.positive, 'upscale only');

  // 5) Circular model link terminates safely
  const cyclicGraph = {
    1: { class_type: 'RerouteModel', inputs: { model: ['2', 0] } },
    2: { class_type: 'RerouteModel', inputs: { model: ['1', 0] } },
    3: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: 'hi' } }
  };
  const cyclicRes = analyzeComfyGraph(cyclicGraph);
  assert.equal(cyclicRes.model, '');
  assert.equal(cyclicRes.positive, 'hi');
});

test('Slice 3: analyzeComfyGraph and parseComfy detect API image nodes, upstream provider config, prompts, and ignore local/non-image nodes', () => {
  // 1) Pure API image node with upstream provider/config link and prompts
  const apiGraph = {
    1: { class_type: 'OpenAIProviderConfig', inputs: { api_model: 'gpt-image-1.5' } },
    2: {
      class_type: 'OpenAIGPTImage1',
      inputs: {
        provider: ['1', 0],
        prompt: 'cyberpunk rooftop neon rain',
        negative_prompt: 'washed out',
        seed: 777,
        size: '1024x1536',
        aspect_ratio: '2:3'
      }
    },
    3: { class_type: 'SaveImage', inputs: { images: ['2', 0] } }
  };
  const apiParsed = parseComfy(null, apiGraph);
  assert.equal(apiParsed.model, 'API: gpt-image-1.5');
  assert.equal(apiParsed.modelFamily, 'GPT Image（API）');
  assert.deepEqual(Object.keys(apiParsed.params).slice(0, 2), ['Model', 'Model family']);
  assert.equal(apiParsed.params.Seed, '777');
  assert.equal(apiParsed.params.Size, '1024x1536');
  assert.equal(apiParsed.params['Aspect ratio'], '2:3');
  assert.equal(apiParsed.positive, 'cyberpunk rooftop neon rain');
  assert.equal(apiParsed.negative, 'washed out');

  // 2) Known class label mapping + HumanizeApiClass + vendor prefix (Comfly) + 80-char truncation
  const fluxApi = analyzeComfyGraph({
    1: { class_type: 'FluxKontextProImageNode', inputs: { prompt: 'edit jacket red', model: 'auto' } }
  });
  assert.equal(fluxApi.model, 'API: FLUX.1 Kontext Pro');
  assert.equal(fluxApi.positive, 'edit jacket red');

  const vendorApi = analyzeComfyGraph({
    1: { class_type: 'Comfly_NanoBanana2TextToImageNode', inputs: { user_prompt: 'banana dragon' } }
  });
  assert.equal(vendorApi.model, 'API: Comfly Nano Banana2 Text To Image');
  assert.equal(vendorApi.positive, 'banana dragon');

  const longApi = analyzeComfyGraph({
    1: { class_type: 'ByteDanceImageEditNode', inputs: { model_name: `seedream-${'x'.repeat(90)}` } }
  });
  assert.equal(longApi.model.length, 80);
  assert.ok(longApi.model.startsWith('API: seedream-'));

  // 3) Dangling sampler (rank >= 10) yields to reachable API image node
  const danglingPlusApi = analyzeComfyGraph({
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sdxl_dangling.safetensors' } },
    2: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: 'dangling' } },
    3: { class_type: 'ByteDanceImageEditNode', inputs: { prompt: 'seededit portrait' } },
    4: { class_type: 'SaveImage', inputs: { images: ['3', 0] } }
  });
  assert.equal(danglingPlusApi.model, 'API: SeedEdit 3.0');
  assert.equal(danglingPlusApi.positive, 'seededit portrait');

  // 4) Non-image API nodes and local same-name nodes must NOT become API models
  const nonImageNodes = analyzeComfyGraph({
    1: { class_type: 'Comfly_Sora2Video', inputs: { prompt: 'video prompt' } },
    2: { class_type: 'GeminiCaptionLLM', inputs: { prompt: 'caption prompt' } },
    3: { class_type: 'FluxKontextImageScale', inputs: { prompt: 'scale only' } },
    4: { class_type: 'MiniMaxH3ImageConditioning', inputs: { prompt: 'local minimax' } },
    5: { class_type: 'SaveImage', inputs: { images: ['3', 0] } }
  });
  assert.equal(nonImageNodes.model, '');
});

test('Slice 4: analyzeComfyGraph extracts modern dual-polarity/single-polarity prompts, linked params, ConditioningZeroOut, and DA-20 LoRAs', () => {
  // 1) TextEncodeQwenImage21 dual-polarity isolation + PrimitiveStringMultiline + RandomNoise->Seed(rgthree) + KSamplerSelect + BasicScheduler + FluxGuidance + EmptyLatentImage
  const modernGraph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'Qwen-Image-2.1.safetensors' } },
    2: { class_type: 'PrimitiveStringMultiline', inputs: { value: 'cinematic portrait of a foxgirl' } },
    3: { class_type: 'PrimitiveStringMultiline', inputs: { value: 'bad anatomy, extra fingers' } },
    4: {
      class_type: 'TextEncodeQwenImage21',
      inputs: { clip: ['99', 0], prompt: ['2', 0], negative_prompt: ['3', 0] }
    },
    5: { class_type: 'ControlNetApplyAdvanced', inputs: { positive: ['4', 0], negative: ['4', 1], strength: 0.6 } },
    6: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['5', 1], cfg: 3.5 } },
    7: { class_type: 'Seed (rgthree)', inputs: { seed: 987654321 } },
    8: { class_type: 'RandomNoise', inputs: { noise_seed: ['7', 0] } },
    9: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler_ancestral' } },
    10: { class_type: 'BasicScheduler', inputs: { scheduler: 'simple', steps: 24, denoise: 1 } },
    11: { class_type: 'SplitSigmas', inputs: { sigmas: ['10', 0], step: 4 } },
    12: { class_type: 'EmptySD3LatentImage', inputs: { width: 832, height: 1216 } },
    13: { class_type: 'FluxGuidance', inputs: { conditioning: ['5', 0], guidance: 2.5 } },
    14: {
      class_type: 'SamplerCustomAdvanced',
      inputs: { noise: ['8', 0], guider: ['6', 0], sampler: ['9', 0], sigmas: ['11', 0], latent_image: ['12', 0] }
    },
    15: { class_type: 'SaveImage', inputs: { images: ['14', 0] } }
  };
  const modernRes = analyzeComfyGraph(modernGraph);
  assert.equal(modernRes.model, 'Qwen-Image-2.1');
  assert.equal(modernRes.positive, 'cinematic portrait of a foxgirl');
  assert.equal(modernRes.negative, 'bad anatomy, extra fingers');
  assert.equal(modernRes.params.Seed, '987654321');
  assert.equal(modernRes.params.Steps, '24');
  assert.equal(modernRes.params['CFG scale'], '3.5');
  assert.equal(modernRes.params.Sampler, 'euler_ancestral');
  assert.equal(modernRes.params.Scheduler, 'simple');
  assert.equal(modernRes.params.Denoise, '1');
  assert.equal(modernRes.params.Guidance, '2.5');
  assert.equal(modernRes.params.Size, '832x1216');

  // 2) Dual-polarity node with empty negative_prompt must NOT bleed positive prompt into negative
  const emptyNegDual = analyzeComfyGraph({
    1: { class_type: 'TextEncodeQwenImage21', inputs: { prompt: 'only positive here', negative_prompt: '' } },
    2: { class_type: 'CFGGuider', inputs: { model: ['3', 0], positive: ['1', 0], negative: ['1', 1], cfg: 1 } },
    3: { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_edit.safetensors' } },
    4: { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['2', 0] } }
  });
  assert.equal(emptyNegDual.positive, 'only positive here');
  assert.equal(emptyNegDual.negative, '');

  // 3) MiniMaxH3ImageConditioning + BasicGuider + ConditioningZeroOut (no placeholder text!) + CLIPTextEncodeFlux linked clip_l/t5xxl
  const minimaxGraph = {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'MiniMax-H3-Image.safetensors' } },
    2: { class_type: 'MiniMaxH3ImageConditioning', inputs: { prompt: 'minimax hero scene' } },
    3: { class_type: 'BasicGuider', inputs: { model: ['1', 0], conditioning: ['2', 0] } },
    4: { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['3', 0] } }
  };
  const minimaxRes = analyzeComfyGraph(minimaxGraph);
  assert.equal(minimaxRes.model, 'MiniMax-H3-Image');
  assert.equal(minimaxRes.positive, 'minimax hero scene');
  assert.equal(minimaxRes.negative, '');

  const zeroOutGraph = {
    1: { class_type: 'PrimitiveStringMultiline', inputs: { value: 'flux clip_l tags' } },
    2: { class_type: 'CLIPTextEncodeFlux', inputs: { clip_l: ['1', 0], t5xxl: 'detailed flux description' } },
    3: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } },
    4: { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev.safetensors' } },
    5: { class_type: 'KSampler', inputs: { model: ['4', 0], positive: ['2', 0], negative: ['3', 0], steps: 20 } }
  };
  const zeroOutRes = analyzeComfyGraph(zeroOutGraph);
  assert.equal(zeroOutRes.positive, 'flux clip_l tags\n\ndetailed flux description');
  assert.equal(zeroOutRes.negative, '');

  // 4) LoRA collection: standard LoraLoader, Power Lora Loader (rgthree), LoRA Stacker, WeiLin JSON (preserving 0 & negative weights)
  const loraRes = analyzeComfyGraph({
    1: { class_type: 'LoraLoaderModelOnly', inputs: { lora_name: 'loras/zero_weight.safetensors', strength_model: 0 } },
    2: { class_type: 'LoraLoader', inputs: { lora_name: 'neg_style.safetensors', strength_model: -0.5 } },
    3: {
      class_type: 'Power Lora Loader (rgthree)',
      inputs: {
        lora_1: { on: true, lora: 'rgthree/power_on.safetensors', strength: 0.75 },
        lora_2: { on: false, lora: 'rgthree/power_off.safetensors', strength: 1.0 },
        lora_3: { on: true, lora: 'rgthree/power_zero.safetensors', strength: 0 }
      }
    },
    4: {
      class_type: 'LoRA Stacker',
      inputs: {
        lora_name_1: 'stack/stacker_a.pt',
        lora_wt_1: -0.25,
        lora_name_2: 'None',
        lora_wt_2: 1.0,
        lora_name_3: 'stacker_b.safetensors',
        model_str_3: 0
      }
    },
    5: {
      class_type: 'WeiLinComfyUILoraLoader',
      inputs: {
        temp_ui: JSON.stringify([{ name: 'should_skip_temp', weight: 1 }]),
        loras_json: JSON.stringify([
          { name: 'weilin_active.safetensors', weight: 0.4, on: true },
          { name: 'weilin_disabled', weight: 0.8, enabled: false },
          { name: 'weilin_zero', weight: 0, active: true },
          { name: 'neg_style.safetensors', weight: 0.9 } // duplicate name ignored
        ])
      }
    }
  });
  assert.deepEqual(loraRes.loras, [
    { name: 'zero_weight', weight: 0 },
    { name: 'neg_style', weight: -0.5 },
    { name: 'power_on', weight: 0.75 },
    { name: 'power_zero', weight: 0 },
    { name: 'stacker_a', weight: -0.25 },
    { name: 'stacker_b', weight: 0 },
    { name: 'weilin_active', weight: 0.4 },
    { name: 'weilin_zero', weight: 0 }
  ]);
});

test('Slice 5: convertComfyUiWorkflow and parseComfy handle UI-only workflows, subgraphs, mode 2/4, Reroute/Get/Set/Primitive, parameters fallback, and heuristics', () => {
  // 1) UI-only workflow with nested subgraphs (2 levels), mode 2 muted, mode 4 bypassed (matching link type), Reroute, GetNode/SetNode, PrimitiveNode(0), Note/MarkdownNote, KSampler control_after_generate, and UI Power Lora Loader
  const uiWorkflow = {
    definitions: {
      subgraphs: [
        {
          id: 'sub-model',
          inputs: [{ name: 'unet_name', type: 'COMBO' }],
          outputs: [{ name: 'MODEL', linkIds: [102] }],
          nodes: [
            {
              id: 1,
              type: 'UNETLoader',
              inputs: [{ name: 'unet_name', type: 'COMBO', link: 101 }]
            },
            {
              id: 2,
              type: 'Reroute',
              inputs: [{ name: '', type: '*', link: 103 }]
            }
          ],
          links: [
            [101, -10, 0, 1, 0, 'COMBO'],
            [103, 1, 0, 2, 0, 'MODEL'],
            [102, 2, 0, -20, 0, 'MODEL']
          ]
        },
        {
          id: 'sub-wrapper',
          inputs: [],
          outputs: [{ name: 'MODEL', linkIds: [201] }],
          nodes: [
            {
              id: 10,
              type: 'sub-model',
              inputs: [{ name: 'unet_name', type: 'COMBO', widget: { name: 'unet_name' }, link: null }],
              widgets_values: ['models/unet/krea2/turbo.safetensors']
            }
          ],
          links: [
            [201, 10, 0, -20, 0, 'MODEL']
          ]
        }
      ]
    },
    nodes: [
      { id: 1, type: 'sub-wrapper', mode: 0, inputs: [], outputs: [{ name: 'MODEL', type: 'MODEL' }] },
      { id: 2, type: 'SetNode', mode: 0, inputs: [{ name: 'MODEL', type: 'MODEL', link: 1 }], widgets_values: ['MainModel'] },
      { id: 3, type: 'GetNode', mode: 0, inputs: [], widgets_values: ['MainModel'] },
      // Bypassed node (mode: 4) with BOTH MODEL and CLIP inputs; MODEL link must pass through!
      {
        id: 4,
        type: 'LoraLoader',
        mode: 4,
        inputs: [
          { name: 'clip', type: 'CLIP', link: 99 },
          { name: 'model', type: 'MODEL', link: 2 }
        ]
      },
      // Muted node (mode: 2) must be dropped; link from it resolves to null
      { id: 5, type: 'CLIPTextEncode', mode: 2, widgets_values: ['muted prompt should not appear'] },
      { id: 6, type: 'PrimitiveNode', mode: 0, widgets_values: ['ui masterpiece, sunset'] },
      { id: 7, type: 'CLIPTextEncode', mode: 0, inputs: [{ name: 'text', type: 'STRING', link: 3 }] },
      { id: 8, type: 'CLIPTextEncode', mode: 0, widgets_values: ['ui lowres, ugly'] },
      { id: 9, type: 'Note', mode: 0, widgets_values: ['workflow author note should be ignored'] },
      { id: 10, type: 'MarkdownNote', mode: 0, widgets_values: ['## markdown note ignored'] },
      {
        id: 11,
        type: 'Power Lora Loader (rgthree)',
        mode: 0,
        inputs: [{ name: 'model', type: 'MODEL', link: 4 }],
        widgets_values: [{}, { type: 'PowerLoraHeaderWidget' }, { on: true, lora: 'ui_style.safetensors', strength: 0 }, { on: false, lora: 'disabled_ui.safetensors', strength: 1 }]
      },
      { id: 12, type: 'PrimitiveNode', mode: 0, widgets_values: [1] },
      {
        id: 13,
        type: 'KSampler',
        mode: 0,
        inputs: [
          { name: 'model', type: 'MODEL', link: 5 },
          { name: 'positive', type: 'CONDITIONING', link: 6 },
          { name: 'negative', type: 'CONDITIONING', link: 7 },
          { name: 'seed', type: 'INT', widget: { name: 'seed' } },
          { name: 'steps', type: 'INT', widget: { name: 'steps' } },
          { name: 'cfg', type: 'FLOAT', widget: { name: 'cfg' } },
          { name: 'sampler_name', type: 'COMBO', widget: { name: 'sampler_name' } },
          { name: 'scheduler', type: 'COMBO', widget: { name: 'scheduler' } },
          { name: 'denoise', type: 'FLOAT', widget: { name: 'denoise' }, link: 8 }
        ],
        widgets_values: [555666, 'randomize', 30, 6.5, 'dpmpp_2m', 'karras', 0.8]
      },
      { id: 14, type: 'SaveImage', mode: 0, inputs: [{ name: 'images', type: 'IMAGE', link: 9 }] }
    ],
    links: [
      [1, 1, 0, 2, 0, 'MODEL'],
      [2, 3, 0, 4, 1, 'MODEL'],
      [3, 6, 0, 7, 0, 'STRING'],
      [4, 4, 0, 11, 0, 'MODEL'],
      [5, 11, 0, 13, 0, 'MODEL'],
      [6, 7, 0, 13, 1, 'CONDITIONING'],
      [7, 8, 0, 13, 2, 'CONDITIONING'],
      [8, 12, 0, 13, 8, 'FLOAT'],
      [9, 13, 0, 14, 0, 'IMAGE'],
      [99, 5, 0, 4, 0, 'CLIP']
    ]
  };

  const converted = convertComfyUiWorkflow(uiWorkflow);
  assert.ok(converted);
  assert.equal(converted['5'], undefined, 'muted node dropped');
  assert.equal(converted['4'], undefined, 'bypassed node dropped');
  assert.equal(converted['2'], undefined, 'SetNode unwrapped');
  assert.equal(converted['3'], undefined, 'GetNode unwrapped');
  assert.equal(converted['6'], undefined, 'PrimitiveNode unwrapped');
  assert.equal(converted['9'], undefined, 'Note skipped');
  assert.equal(converted['10'], undefined, 'MarkdownNote skipped');
  assert.deepEqual(converted['1:10:1'].inputs.unet_name, 'models/unet/krea2/turbo.safetensors');
  assert.deepEqual(converted['11'].inputs.model, ['1:10:1', 0]);

  const uiParsed = parseComfy(JSON.stringify(uiWorkflow), '');
  assert.equal(uiParsed.model, 'krea2/turbo');
  assert.equal(uiParsed.modelFamily, 'Krea 2');
  assert.equal(uiParsed.positive, 'ui masterpiece, sunset');
  assert.equal(uiParsed.negative, 'ui lowres, ugly');
  assert.equal(uiParsed.params.Seed, '555666');
  assert.equal(uiParsed.params.Steps, '30');
  assert.equal(uiParsed.params['CFG scale'], '6.5');
  assert.equal(uiParsed.params.Sampler, 'dpmpp_2m');
  assert.equal(uiParsed.params.Scheduler, 'karras');
  assert.equal(uiParsed.params.Denoise, '1');
  assert.deepEqual(uiParsed.loras, [{ name: 'ui_style', weight: 0 }]);

  // 2) Subgraph nesting stops beyond depth 4 without crashing
  let deepDefs = [];
  for (let d = 1; d <= 6; d += 1) {
    const innerType = d < 6 ? `sub-${d + 1}` : 'UNETLoader';
    deepDefs.push({
      id: `sub-${d}`,
      outputs: [{ name: 'MODEL', linkIds: [1] }],
      nodes: [{ id: 1, type: innerType, widgets_values: d === 6 ? ['too_deep.safetensors'] : [] }],
      links: [[1, 1, 0, -20, 0, 'MODEL']]
    });
  }
  const deepConverted = convertComfyUiWorkflow({
    definitions: { subgraphs: deepDefs },
    nodes: [{ id: 1, type: 'sub-1' }],
    links: []
  });
  assert.ok(deepConverted['1:1:1:1:1']);
  assert.equal(deepConverted['1:1:1:1:1:1'], undefined, 'depth > 4 stops expanding');

  // 3) API prompt lacks model -> filled from UI workflow while preserving API positive/negative
  const partialApi = {
    1: { class_type: 'CLIPTextEncode', inputs: { text: 'api positive prompt' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'api negative prompt' } },
    3: { class_type: 'KSampler', inputs: { positive: ['1', 0], negative: ['2', 0], steps: 18 } }
  };
  const mergedRes = parseComfy(uiWorkflow, partialApi);
  assert.equal(mergedRes.model, 'krea2/turbo');
  assert.equal(mergedRes.positive, 'api positive prompt');
  assert.equal(mergedRes.negative, 'api negative prompt');
  assert.equal(mergedRes.params.Steps, '18');

  // 4) Step 3 A1111 parameters fallback (fills model/prompt when missing, skips non-generative Model)
  const noModelPrompt = {
    1: { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512 } }
  };
  const withParams = parseComfy(
    null,
    noModelPrompt,
    'a1111 hero\nNegative prompt: a1111 bad\nSteps: 22, Sampler: Euler a, Model: checkpoints/ponyDiffusionV6XL.safetensors, Seed: 77'
  );
  assert.equal(withParams.model, 'ponyDiffusionV6XL');
  assert.equal(withParams.modelFamily, 'Pony');
  assert.equal(withParams.positive, 'a1111 hero');
  assert.equal(withParams.negative, 'a1111 bad');
  assert.equal(withParams.params.Seed, '77');

  const nonGenParams = parseComfy(
    null,
    noModelPrompt,
    'upscaled cat\nSteps: 10, Model: 4x-UltraSharp.pth'
  );
  assert.equal(nonGenParams.model, '');
  assert.equal(nonGenParams.positive, 'upscaled cat');

  // 5) Step 4 heuristic model + fallback text collection (skipping excluded loaders, non-gen models, and junk texts)
  const heuristicGraph = {
    1: { class_type: 'UpscaleModelLoader', inputs: { model_name: '4x-UltraSharp.pth' } },
    2: { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    3: { class_type: 'LoraLoader', inputs: { lora_name: 'my_lora.safetensors', strength_model: 0.5 } },
    4: { class_type: 'UNETLoader', inputs: { unet_name: 'diffusion_models/animagine-xl-4.0.safetensors' } },
    5: { class_type: 'ShowText', inputs: { text: '{"b64_json":"AAAA"}' } },
    6: { class_type: 'StringNode', inputs: { value: 'C:\\outputs\\img_001.png' } },
    7: { class_type: 'SavePath', inputs: { text: '%date:yyyy-MM-dd%/output.png' } },
    8: { class_type: 'CLIPTextEncode', inputs: { text: 'beautiful aurora night sky' } }
  };
  const heuristicRes = parseComfy(null, heuristicGraph);
  assert.equal(heuristicRes.model, 'animagine-xl-4.0');
  assert.equal(heuristicRes.modelFamily, 'Animagine XL');
  assert.equal(heuristicRes.positive, 'beautiful aurora night sky');
  assert.deepEqual(heuristicRes.loras, [{ name: 'my_lora', weight: 0.5 }]);

  // 6) Edge cases: PrimitiveNode(0) denoise + start_at_step + chained sampler (+2) + select switch + Efficient Loader + widgets_values_named subgraph
  const edgeRes = analyzeComfyGraph({
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'first_ckpt.safetensors' } },
    2: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'selected_ckpt.safetensors' } },
    3: { class_type: 'ImpactSwitch', inputs: { select: 2, input1: ['1', 0], input2: ['2', 0] } },
    4: { class_type: 'Efficient Loader', inputs: { positive: 'efficient pos', negative: 'efficient neg' } },
    // Node 5 has lower ID, positive from sampler 6 (+2) and start_at_step=5 (+1) -> rank 3
    5: { class_type: 'KSamplerAdvanced', inputs: { model: ['1', 0], positive: ['6', 0], start_at_step: 5, steps: 20 } },
    6: { class_type: 'KSampler', inputs: { model: ['3', 0], positive: ['4', 0], negative: ['4', 1], steps: 28, denoise: 1 } },
    7: { class_type: 'SaveImage', inputs: { images: ['5', 0] } }
  });
  assert.equal(edgeRes.model, 'selected_ckpt');
  assert.equal(edgeRes.positive, 'efficient pos');
  assert.equal(edgeRes.negative, 'efficient neg');
  assert.equal(edgeRes.params.Steps, '28');

  const uiZeroPrimitive = parseComfy({
    definitions: {
      subgraphs: [{
        id: 'named-sub',
        inputs: [{ name: 'ckpt_name', type: 'COMBO' }],
        outputs: [{ name: 'MODEL', linkIds: [11] }],
        nodes: [{ id: 1, type: 'CheckpointLoaderSimple', inputs: [{ name: 'ckpt_name', type: 'COMBO', link: 10 }] }],
        links: [[10, -10, 0, 1, 0, 'COMBO'], [11, 1, 0, -20, 0, 'MODEL']]
      }]
    },
    nodes: [
      { id: 1, type: 'named-sub', inputs: [{ name: 'ckpt_name', widget: { name: 'ckpt_name' }, link: null }], widgets_values_named: { ckpt_name: 'plantMilk_v2.safetensors' } },
      { id: 2, type: 'PrimitiveNode', widgets_values: [0] },
      { id: 3, type: 'CLIPTextEncode', widgets_values: ['zero denoise prompt'] },
      {
        id: 4,
        type: 'KSampler',
        inputs: [
          { name: 'model', type: 'MODEL', link: 1 },
          { name: 'positive', type: 'CONDITIONING', link: 2 },
          { name: 'denoise', type: 'FLOAT', widget: { name: 'denoise' }, link: 3 }
        ],
        widgets_values: [1]
      }
    ],
    links: [
      [1, 1, 0, 4, 0, 'MODEL'],
      [2, 3, 0, 4, 1, 'CONDITIONING'],
      [3, 2, 0, 4, 2, 'FLOAT']
    ]
  }, null);
  assert.equal(uiZeroPrimitive.model, 'plantMilk_v2');
  assert.equal(uiZeroPrimitive.modelFamily, 'Illustrious');
  assert.equal(uiZeroPrimitive.params.Denoise, '0');
});

test('Review Fix Slice 3: dual-polarity encoders isolate slot 0/1 even when negative_prompt is omitted or UI widgets are unnamed', () => {
  // 1) API dual-output node with prompt / positive_prompt and omitted negative_prompt, wired slot 0 -> positive, slot 1 -> negative (including through FluxGuidance)
  for (const posKey of ['prompt', 'positive_prompt', 'positive', 'text_positive']) {
    const omittedNegRes = analyzeComfyGraph({
      1: { class_type: 'UNETLoader', inputs: { unet_name: 'Qwen-Image-2.1.safetensors' } },
      2: { class_type: 'TextEncodeQwenImage21', inputs: { [posKey]: 'qwen hero scene' } },
      3: { class_type: 'FluxGuidance', inputs: { conditioning: ['2', 1], guidance: 2.5 } },
      4: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], cfg: 1 } },
      5: { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['4', 0] } }
    });
    assert.equal(omittedNegRes.positive, 'qwen hero scene', `${posKey} positive`);
    assert.equal(omittedNegRes.negative, '', `${posKey} must not leak into slot 1 negative`);
  }

  // 2) Unnamed UI dual-output text encoder with both positive & negative widgets -> no cross-polarity leak
  const unnamedDualUi = parseComfy({
    nodes: [
      { id: 1, type: 'UNETLoader', widgets_values: ['Qwen-Image-2.1.safetensors'] },
      { id: 2, type: 'TextEncodeQwenImage21', inputs: [{ name: 'clip', type: 'CLIP', link: null }], widgets_values: ['ui dual positive', 'ui dual negative'] },
      {
        id: 3,
        type: 'KSampler',
        inputs: [
          { name: 'model', type: 'MODEL', link: 1 },
          { name: 'positive', type: 'CONDITIONING', link: 2 },
          { name: 'negative', type: 'CONDITIONING', link: 3 }
        ]
      }
    ],
    links: [
      [1, 1, 0, 3, 0, 'MODEL'],
      [2, 2, 0, 3, 1, 'CONDITIONING'],
      [3, 2, 1, 3, 2, 'CONDITIONING']
    ]
  }, null);
  assert.equal(unnamedDualUi.positive, 'ui dual positive');
  assert.equal(unnamedDualUi.negative, 'ui dual negative');

  // 3) Unnamed UI dual-output text encoder with empty negative widget -> slot 1 negative stays empty
  const unnamedEmptyNegUi = parseComfy({
    nodes: [
      { id: 1, type: 'UNETLoader', widgets_values: ['Qwen-Image-2.1.safetensors'] },
      { id: 2, type: 'TextEncodeQwenImage21', inputs: [], widgets_values: ['ui positive only', ''] },
      {
        id: 3,
        type: 'KSampler',
        inputs: [
          { name: 'model', type: 'MODEL', link: 1 },
          { name: 'positive', type: 'CONDITIONING', link: 2 },
          { name: 'negative', type: 'CONDITIONING', link: 3 }
        ]
      }
    ],
    links: [
      [1, 1, 0, 3, 0, 'MODEL'],
      [2, 2, 0, 3, 1, 'CONDITIONING'],
      [3, 2, 1, 3, 2, 'CONDITIONING']
    ]
  }, null);
  assert.equal(unnamedEmptyNegUi.positive, 'ui positive only');
  assert.equal(unnamedEmptyNegUi.negative, '');

  // 4) Ordinary 2-node CLIPTextEncode (slot 0 negative) continues to read inputs.text normally
  const ordinaryTwoNode = analyzeComfyGraph({
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sdxl.safetensors' } },
    2: { class_type: 'CLIPTextEncode', inputs: { text: 'ordinary positive' } },
    3: { class_type: 'CLIPTextEncode', inputs: { text: 'ordinary negative' } },
    4: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0] } }
  });
  assert.equal(ordinaryTwoNode.positive, 'ordinary positive');
  assert.equal(ordinaryTwoNode.negative, 'ordinary negative');
});

test('Review Fix Slice 5: UI subgraph fan-out and node count are bounded to prevent DoS', () => {
  // 4-level subgraph fan-out: 15^3 = 3375 leaf scopes * 3 nodes > 10,000 if unbounded
  const fanoutNodes = count => Array.from({ length: count }, (_, idx) => ({ id: idx + 1, type: 'sub-leaf', widgets_values: ['pos'] }));
  const fanoutWorkflow = {
    definitions: {
      subgraphs: [
        { id: 'sub-1', nodes: Array.from({ length: 15 }, (_, idx) => ({ id: idx + 1, type: 'sub-2' })), links: [] },
        { id: 'sub-2', nodes: Array.from({ length: 15 }, (_, idx) => ({ id: idx + 1, type: 'sub-3' })), links: [] },
        { id: 'sub-3', nodes: fanoutNodes(15), links: [] },
        { id: 'sub-leaf', nodes: [{ id: 1, type: 'CLIPTextEncode', widgets_values: ['fanout'] }, { id: 2, type: 'Note', widgets_values: ['n'] }], links: [] }
      ]
    },
    nodes: [{ id: 1, type: 'sub-1' }],
    links: []
  };
  const start = Date.now();
  const convertedFanout = convertComfyUiWorkflow(fanoutWorkflow);
  assert.ok(Date.now() - start < 500, 'fan-out conversion must stay bounded and fast');
  assert.ok(convertedFanout);
  const keys = Object.keys(convertedFanout);
  const distinctScopes = new Set(keys.map(k => (k.includes(':') ? k.slice(0, k.lastIndexOf(':')) : '')));
  assert.ok(distinctScopes.size <= 256, `expected <= 256 expanded scopes, got ${distinctScopes.size}`);
  assert.ok(keys.length <= 10000, `expected <= 10000 nodes, got ${keys.length}`);

  // Large flat node array is capped at MAX_UI_NODES (10,000)
  const hugeFlat = {
    nodes: Array.from({ length: 12000 }, (_, idx) => ({ id: idx + 1, type: 'CLIPTextEncode', widgets_values: [`p${idx}`] })),
    links: []
  };
  const convertedFlat = convertComfyUiWorkflow(hugeFlat);
  assert.ok(convertedFlat);
  assert.ok(Object.keys(convertedFlat).length <= 10000, `expected <= 10000 flat nodes, got ${Object.keys(convertedFlat).length}`);
});

test('Bug 2: bypassed multi-output UI nodes align output slots to inputs and never copy positive into negative', () => {
  // 1) Bypassed ControlNetApplyAdvanced with disconnected negative input -> negative stays empty
  const disconnectedNegWf = {
    nodes: [
      { id: 1, type: 'CheckpointLoaderSimple', widgets_values: ['sdxl.safetensors'] },
      { id: 2, type: 'CLIPTextEncode', widgets_values: ['bypassed positive'] },
      {
        id: 3,
        type: 'ControlNetApplyAdvanced',
        mode: 4,
        inputs: [
          { name: 'positive', type: 'CONDITIONING', link: 2 },
          { name: 'negative', type: 'CONDITIONING', link: null },
          { name: 'control_net', type: 'CONTROL_NET', link: null }
        ],
        outputs: [
          { name: 'positive', type: 'CONDITIONING', links: [3] },
          { name: 'negative', type: 'CONDITIONING', links: [4] }
        ]
      },
      {
        id: 4,
        type: 'KSampler',
        inputs: [
          { name: 'model', type: 'MODEL', link: 1 },
          { name: 'positive', type: 'CONDITIONING', link: 3 },
          { name: 'negative', type: 'CONDITIONING', link: 4 }
        ]
      }
    ],
    links: [
      [1, 1, 0, 4, 0, 'MODEL'],
      [2, 2, 0, 3, 0, 'CONDITIONING'],
      [3, 3, 0, 4, 1, 'CONDITIONING'],
      [4, 3, 1, 4, 2, 'CONDITIONING']
    ]
  };
  const res1 = parseComfy(disconnectedNegWf, null);
  assert.equal(res1.positive, 'bypassed positive');
  assert.equal(res1.negative, '');

  // 2) Bypassed node with non-matching output names aligns by matching-type slot position
  const slotAlignedWf = {
    nodes: [
      { id: 1, type: 'CheckpointLoaderSimple', widgets_values: ['sdxl.safetensors'] },
      { id: 2, type: 'CLIPTextEncode', widgets_values: ['pos branch'] },
      { id: 3, type: 'CLIPTextEncode', widgets_values: ['neg branch'] },
      {
        id: 4,
        type: 'ControlNetApplyAdvanced',
        mode: 4,
        inputs: [
          { name: 'control_net', type: 'CONTROL_NET', link: null },
          { name: 'positive', type: 'CONDITIONING', link: 2 },
          { name: 'negative', type: 'CONDITIONING', link: 3 }
        ],
        outputs: [
          { name: 'COND_A', type: 'CONDITIONING', links: [4] },
          { name: 'COND_B', type: 'CONDITIONING', links: [5] }
        ]
      },
      {
        id: 5,
        type: 'KSampler',
        inputs: [
          { name: 'model', type: 'MODEL', link: 1 },
          { name: 'positive', type: 'CONDITIONING', link: 4 },
          { name: 'negative', type: 'CONDITIONING', link: 5 }
        ]
      }
    ],
    links: [
      [1, 1, 0, 5, 0, 'MODEL'],
      [2, 2, 0, 4, 1, 'CONDITIONING'],
      [3, 3, 0, 4, 2, 'CONDITIONING'],
      [4, 4, 0, 5, 1, 'CONDITIONING'],
      [5, 4, 1, 5, 2, 'CONDITIONING']
    ]
  };
  const res2 = parseComfy(slotAlignedWf, null);
  assert.equal(res2.positive, 'pos branch');
  assert.equal(res2.negative, 'neg branch');

  // 3) Ambiguous bypassed node (2 matching inputs, 1 generic output with no name match) stays unresolved
  const ambiguousWf = {
    nodes: [
      { id: 1, type: 'CLIPTextEncode', widgets_values: ['first cond'] },
      { id: 2, type: 'CLIPTextEncode', widgets_values: ['second cond'] },
      {
        id: 3,
        type: 'ConditioningCombine',
        mode: 4,
        inputs: [
          { name: 'conditioning_1', type: 'CONDITIONING', link: 1 },
          { name: 'conditioning_2', type: 'CONDITIONING', link: 2 }
        ],
        outputs: [
          { name: 'OUT', type: 'CONDITIONING', links: [3] }
        ]
      },
      {
        id: 4,
        type: 'KSampler',
        inputs: [{ name: 'positive', type: 'CONDITIONING', link: 3 }]
      }
    ],
    links: [
      [1, 1, 0, 3, 0, 'CONDITIONING'],
      [2, 2, 0, 3, 1, 'CONDITIONING'],
      [3, 3, 0, 4, 0, 'CONDITIONING']
    ]
  };
  const convertedAmbiguous = convertComfyUiWorkflow(ambiguousWf);
  assert.equal(convertedAmbiguous['4'].inputs.positive, undefined);
});

test('Bug 3: ConditioningZeroOut keeps prompts intentionally empty instead of reviving upstream text via fallback', () => {
  // 1) KSampler with both positive and negative zeroed downstream of TextEncodeQwenImage21
  const bothZeroed = parseComfy(null, {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'Qwen-Image-2.1.safetensors' } },
    2: { class_type: 'TextEncodeQwenImage21', inputs: { prompt: 'upstream qwen pos', negative_prompt: 'upstream qwen neg' } },
    3: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 0] } },
    4: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['2', 1] } },
    5: { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['3', 0], negative: ['4', 0], steps: 20 } }
  });
  assert.equal(bothZeroed.model, 'Qwen-Image-2.1');
  assert.equal(bothZeroed.positive, '');
  assert.equal(bothZeroed.negative, '');

  // 2) SamplerCustomAdvanced + CFGGuider + FluxGuidance -> ConditioningZeroOut (with UI workflow lacking model)
  const guiderZeroed = parseComfy(
    {
      nodes: [
        { id: 1, type: 'UNETLoader', widgets_values: ['Qwen-Image-2.1.safetensors'] },
        { id: 2, type: 'TextEncodeQwenImage21', widgets_values: ['ui qwen pos', 'ui qwen neg'] }
      ],
      links: []
    },
    {
      1: { class_type: 'TextEncodeQwenImage21', inputs: { prompt: 'api pos', negative_prompt: 'api neg' } },
      2: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['1', 0] } },
      3: { class_type: 'FluxGuidance', inputs: { conditioning: ['2', 0], guidance: 3.5 } },
      4: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['1', 1] } },
      5: { class_type: 'CFGGuider', inputs: { positive: ['3', 0], negative: ['4', 0], cfg: 1 } },
      6: { class_type: 'SamplerCustomAdvanced', inputs: { guider: ['5', 0] } }
    }
  );
  assert.equal(guiderZeroed.model, 'Qwen-Image-2.1');
  assert.equal(guiderZeroed.positive, '');
  assert.equal(guiderZeroed.negative, '');

  // 3) True failed-extraction fallback still works and keeps negative separate from positive
  const fallbackSeparated = parseComfy(null, {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'Qwen-Image-2.1.safetensors' } },
    2: { class_type: 'TextEncodeQwenImage21', inputs: { prompt: 'fallback pos', negative_prompt: 'fallback neg' } }
  });
  assert.equal(fallbackSeparated.positive, 'fallback pos');
  assert.equal(fallbackSeparated.negative, 'fallback neg');
});

test('Bug 4: linked selectors (PrimitiveBoolean/PrimitiveInt) in switch nodes pick only the selected branch', () => {
  // 1) API graph: IfElseNode driven by PrimitiveBoolean(false) picks on_false (Z-Image), not on_true (FLUX)
  const linkedFalseApi = parseComfy(null, {
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev.safetensors' } },
    2: { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo.safetensors' } },
    3: { class_type: 'PrimitiveBoolean', inputs: { value: false } },
    4: { class_type: 'IfElseNode', inputs: { boolean: ['3', 0], on_true: ['1', 0], on_false: ['2', 0] } },
    5: { class_type: 'CLIPTextEncode', inputs: { text: 'switch test' } },
    6: { class_type: 'KSampler', inputs: { model: ['4', 0], positive: ['5', 0], steps: 20 } }
  });
  assert.equal(linkedFalseApi.model, 'z_image_turbo');
  assert.equal(linkedFalseApi.modelFamily, 'Z-Image');

  // 2) Definitively false selector does NOT fall back to on_true when on_false yields no generative model
  const falseNoFallback = analyzeComfyGraph({
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev.safetensors' } },
    2: { class_type: 'PrimitiveBoolean', inputs: { value: false } },
    3: { class_type: 'IfElseNode', inputs: { boolean: ['2', 0], on_true: ['1', 0] } },
    4: { class_type: 'KSampler', inputs: { model: ['3', 0], positive: 'no fallback' } }
  });
  assert.equal(falseNoFallback.model, '');

  // 3) UI workflow: PrimitiveBoolean(false) (unnamed widgets_values) driving IfElseNode picks on_false
  const linkedFalseUi = parseComfy({
    nodes: [
      { id: 1, type: 'UNETLoader', widgets_values: ['flux1-dev.safetensors'] },
      { id: 2, type: 'UNETLoader', widgets_values: ['z_image_turbo.safetensors'] },
      { id: 3, type: 'PrimitiveBoolean', widgets_values: [false] },
      {
        id: 4,
        type: 'IfElseNode',
        inputs: [
          { name: 'boolean', type: 'BOOLEAN', link: 3 },
          { name: 'on_true', type: 'MODEL', link: 1 },
          { name: 'on_false', type: 'MODEL', link: 2 }
        ]
      },
      { id: 5, type: 'CLIPTextEncode', widgets_values: ['ui switch test'] },
      {
        id: 6,
        type: 'KSampler',
        inputs: [
          { name: 'model', type: 'MODEL', link: 4 },
          { name: 'positive', type: 'CONDITIONING', link: 5 }
        ]
      }
    ],
    links: [
      [1, 1, 0, 4, 1, 'MODEL'],
      [2, 2, 0, 4, 2, 'MODEL'],
      [3, 3, 0, 4, 0, 'BOOLEAN'],
      [4, 4, 0, 6, 0, 'MODEL'],
      [5, 5, 0, 6, 1, 'CONDITIONING']
    ]
  }, null);
  assert.equal(linkedFalseUi.model, 'z_image_turbo');
  assert.equal(linkedFalseUi.modelFamily, 'Z-Image');

  // 4) Linked PrimitiveInt(2) in ImpactSwitch selects ONLY input2 (and never falls back to input1)
  const linkedSelect = analyzeComfyGraph({
    1: { class_type: 'UNETLoader', inputs: { unet_name: 'flux1-dev.safetensors' } },
    2: { class_type: 'PrimitiveInt', inputs: { value: 2 } },
    3: { class_type: 'ImpactSwitch', inputs: { select: ['2', 0], input1: ['1', 0] } },
    4: { class_type: 'KSampler', inputs: { model: ['3', 0], positive: 'select test' } }
  });
  assert.equal(linkedSelect.model, '');
});
