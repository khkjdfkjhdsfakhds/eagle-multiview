'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  truncateModelName,
  stripModelExt,
  cleanModelName,
  cleanMainModelName,
  modelNameTokens,
  isNonGenerativeModelName,
  NAI_HASH_FAMILIES,
  classifyNaiFamily,
  classifyApiFamily,
  classifySeriesFamily,
  classifyModelFamily,
  extractNovelAIModel,
  extractOtherAIModel,
  orderedParamEntries,
  normalizeParamsWithModel,
  attachModelMetadata
} = require('../src/ai-model-metadata');

test('Slice 1: stripModelExt removes known weight extensions case-insensitively', () => {
  assert.equal(stripModelExt('flux1-dev.safetensors'), 'flux1-dev');
  assert.equal(stripModelExt('model.SAFETENSORS'), 'model');
  assert.equal(stripModelExt('legacy.ckpt'), 'legacy');
  assert.equal(stripModelExt('weights.sft'), 'weights');
  assert.equal(stripModelExt('lora.pt'), 'lora');
  assert.equal(stripModelExt('upscale.pth'), 'upscale');
  assert.equal(stripModelExt('pytorch_model.bin'), 'pytorch_model');
  assert.equal(stripModelExt('qwen-image-Q4_K_M.gguf'), 'qwen-image-Q4_K_M');
  assert.equal(stripModelExt('model.v1.5'), 'model.v1.5');
  assert.equal(stripModelExt('.safetensors'), '.safetensors');
  assert.equal(stripModelExt(''), '');
  assert.equal(stripModelExt(null), '');
});

test('Slice 1: cleanModelName extracts basename, strips quotes/ext, and caps at 80 chars', () => {
  assert.equal(cleanModelName('  "loras/style/krea2/turbo.safetensors"  '), 'turbo');
  assert.equal(cleanModelName("'C:\\ComfyUI\\models\\loras\\detail_v2.PT'"), 'detail_v2');
  assert.equal(cleanModelName('   '), '');
  assert.equal(cleanModelName(undefined), '');
  const longName = `${'a'.repeat(90)}.safetensors`;
  assert.equal(cleanModelName(longName).length, 80);
});

test('Slice 1: cleanMainModelName preserves nearest meaningful parent dir for generic stems', () => {
  assert.equal(cleanMainModelName('models/unet/krea2/turbo.safetensors'), 'krea2/turbo');
  assert.equal(
    cleanMainModelName('C:\\ComfyUI\\diffusion_models\\Qwen-Image-2.1\\transformer\\diffusion_pytorch_model.safetensors'),
    'Qwen-Image-2.1/diffusion_pytorch_model'
  );
  assert.equal(
    cleanMainModelName('checkpoints/flux2-klein/model-00001-of-00002.safetensors'),
    'flux2-klein/model-00001-of-00002'
  );
  assert.equal(cleanMainModelName('custom_model/model_fp16.sft'), 'custom_model/model_fp16');
  assert.equal(cleanMainModelName('models/unet/turbo.safetensors'), 'turbo');
  assert.equal(cleanMainModelName('checkpoints/Illustrious/waiNSFW_v14.safetensors'), 'waiNSFW_v14');
  assert.equal(cleanMainModelName(`"${'dir'.repeat(30)}/model.safetensors"`).length, 80);
  assert.equal(cleanMainModelName(''), '');
});

test('Slice 2: modelNameTokens splits camelCase and non-ASCII boundaries into space-padded lowercase tokens', () => {
  assert.equal(modelNameTokens('kirazuriAnima_v40'), ' kirazuri anima v40 ');
  assert.equal(modelNameTokens('animaPencilXL_v500'), ' anima pencil xl v500 ');
  assert.equal(modelNameTokens('FLUX1_dev'), ' flux1 dev ');
  assert.equal(modelNameTokens('CLIPVision'), ' clip vision ');
  assert.equal(modelNameTokens('中文Qwen2.5-VL'), ' qwen2 5 vl ');
  assert.equal(modelNameTokens(''), ' ');
  assert.equal(modelNameTokens(null), ' ');
  assert.equal(modelNameTokens('---'), ' ');
});

test('Slice 2: isNonGenerativeModelName excludes auxiliary/VLM/LLM models without flagging Qwen Image or samaritan', () => {
  for (const nonGen of [
    '4x-UltraSharp',
    '2x_NMKD-Superscale',
    'RealESRGAN_x4plus',
    'SeedVR2_3B',
    'birefnet-general',
    'yolo11m',
    'sam_vit_b_01ec64',
    'sam2.1_hiera_large',
    'controlnet-union-sdxl',
    'ip-adapter-plus',
    'wd-v1-4-moat-tagger-v2',
    'Florence-2-large',
    'JoyCaption-Alpha',
    'llava-v1.5',
    'gemma-2-2b',
    'huihui-ai/Qwen2.5-7B',
    'Qwen2.5-VL-7B-Instruct-abliterated',
    'Qwen3-8B-Instruct',
    'mmproj-F16',
    'Llama-3-8B',
    'real_sr_x4',
    'face_segm_v1',
    'person_bbox_v2'
  ]) {
    assert.equal(isNonGenerativeModelName(nonGen), true, `Expected non-generative: ${nonGen}`);
  }

  for (const gen of [
    'Qwen-Image-2.1',
    'qwen_image_edit_2509',
    'qwen_mage_rapid-AIO',
    'Qwen3-Image-Edit',
    'samaritan3dCartoon_v40SDXL',
    'flux1-dev',
    'flux2-klein',
    '',
    null
  ]) {
    assert.equal(isNonGenerativeModelName(gen), false, `Expected generative: ${gen}`);
  }
});

test('Slice 3: NAI_HASH_FAMILIES contains all 33 Kokomi + CasRand Forge hashes', () => {
  const expected = {
    '0ADF9AB7': 'NAI V5 Full',
    '81E2A1BD': 'NAI V5 Full',
    '70AB5786': 'NAI V5 Full Turbo',
    '93F4BD30': 'NAI V5 Full Turbo',
    DB276663: 'NAI V5 Curated',
    AD5A716B: 'NAI V5 Curated',
    '657484A5': 'NAI V5 Full Inpainting',
    '4BDE2A90': 'NAI V4.5 Full',
    B9F340FD: 'NAI V4.5 Full',
    F3D95188: 'NAI V4.5 Full',
    C02D4F98: 'NAI V4.5 Curated',
    B5A2A797: 'NAI V4.5 Curated',
    '5AB81C7C': 'NAI V4.5 Curated',
    '1229B44F': 'NAI V4.5 Full Inpainting',
    '37442FCA': 'NAI V4 Full',
    '79F47848': 'NAI V4 Full',
    '4F49EC75': 'NAI V4 Full',
    CA4B7203: 'NAI V4 Full',
    F6302A9D: 'NAI V4 Full',
    F6E18726: 'NAI V4 Curated',
    '7ABFFA2A': 'NAI V4 Curated',
    C1CCBA86: 'NAI V4 Curated',
    '770A9E12': 'NAI V4 Curated',
    C1E1DE52: 'NAI V3',
    '7BCCAA2C': 'NAI V3',
    B0BDF6C1: 'NAI V3',
    '1120E6A9': 'NAI V3',
    '8BA2AF87': 'NAI V3',
    '9CC2F394': 'NAI V3 Furry',
    '4BE8C60C': 'NAI V3 Furry',
    C8704949: 'NAI V3 Furry',
    '37C2B166': 'NAI V3 Furry',
    F306816B: 'NAI V3 Furry'
  };
  assert.equal(Object.keys(NAI_HASH_FAMILIES).length, 33);
  assert.deepEqual(NAI_HASH_FAMILIES, expected);
});

test('Slice 3: classifyNaiFamily resolves hashes, API names, unknown version fallbacks, and placeholders', () => {
  assert.equal(classifyNaiFamily('NovelAI Diffusion V5 0ADF9AB7'), 'NAI V5 Full');
  assert.equal(classifyNaiFamily('NovelAI Diffusion V5 70AB5786'), 'NAI V5 Full Turbo');
  assert.equal(classifyNaiFamily('DiffusionModelMetaName.NAIv5 DB276663'), 'NAI V5 Curated');
  assert.equal(classifyNaiFamily('NovelAI Diffusion V5 657484A5'), 'NAI V5 Full Inpainting');
  assert.equal(classifyNaiFamily('NovelAI Diffusion V4.5 4BDE2A90AI generated image'), 'NAI V4.5 Full');
  assert.equal(classifyNaiFamily('DiffusionModelMetaName.NAIv4next B5A2A797'), 'NAI V4.5 Curated');
  assert.equal(classifyNaiFamily('novelai diffusion v4.5 1229b44f'), 'NAI V4.5 Full Inpainting');
  assert.equal(classifyNaiFamily('Stable Diffusion XL 9CC2F394'), 'NAI V3 Furry');

  assert.equal(classifyNaiFamily('nai-diffusion-3'), 'NAI V3');
  assert.equal(classifyNaiFamily('nai-diffusion-furry-3'), 'NAI V3 Furry');
  assert.equal(classifyNaiFamily('nai-diffusion-furry-3-inpainting'), 'NAI V3 Furry Inpainting');
  assert.equal(classifyNaiFamily('nai-diffusion-4-curated-preview'), 'NAI V4 Curated');
  assert.equal(classifyNaiFamily('nai-diffusion-4-curated-preview-inpainting'), 'NAI V4 Curated Inpainting');
  assert.equal(classifyNaiFamily('nai-diffusion-4-5-full-inpainting'), 'NAI V4.5 Full Inpainting');
  assert.equal(classifyNaiFamily('nai-diffusion-5-full-medium'), 'NAI V5 Full Turbo');
  assert.equal(classifyNaiFamily('nai-diffusion-5-full-medium-inpainting'), 'NAI V5 Full Turbo Inpainting');

  assert.equal(classifyNaiFamily('NovelAI Diffusion V4.5 DEADBEEF'), 'NAI V4.5（其它）');
  assert.equal(classifyNaiFamily('DiffusionModelMetaName.NAIv4next DEADBEEF'), 'NAI V4.5（其它）');
  assert.equal(classifyNaiFamily('NovelAI Diffusion V5 DEADBEEF'), 'NAI V5（其它）');
  assert.equal(classifyNaiFamily('NovelAI Diffusion V4 DEADBEEF'), 'NAI V4（其它）');
  assert.equal(classifyNaiFamily('Stable Diffusion XL DEADBEEF'), 'NAI V3');

  assert.equal(classifyNaiFamily(''), 'NovelAI（未知型号）');
  assert.equal(classifyNaiFamily('Cleaned'), 'NovelAI（未知型号）');
  assert.equal(classifyNaiFamily('NovelAI'), 'NovelAI（未知型号）');
  assert.equal(classifyNaiFamily('NovelAI V4+'), 'NovelAI（未知型号）');
});

test('Slice 4: classifyApiFamily maps all 12 provider groups and falls back to 其它 API', () => {
  const cases = [
    ['API: gpt-image-1', 'GPT Image（API）'],
    ['API: dall-e-3', 'GPT Image（API）'],
    ['API: Sora', 'GPT Image（API）'],
    ['API: gemini-2.5-flash-image', 'Gemini（API）'],
    ['API: nano-banana-pro', 'Gemini（API）'],
    ['API: seedream-3.0', 'Seedream（API）'],
    ['API: 即梦', 'Seedream（API）'],
    ['API: ByteDance-SeedEdit', 'Seedream（API）'],
    ['API: flux-1.1-pro', 'FLUX（API）'],
    ['API: bfl-kontext-max', 'FLUX（API）'],
    ['API: Ideogram V3', 'Ideogram（API）'],
    ['API: Recraft V3', 'Recraft（API）'],
    ['API: Kling-1.6', 'Kling（API）'],
    ['API: 可灵', 'Kling（API）'],
    ['API: MiniMax-Hailuo', 'MiniMax（API）'],
    ['API: image-01', 'MiniMax（API）'],
    ['API: Stable Image Ultra', 'Stability（API）'],
    ['API: sd3.5-large', 'Stability（API）'],
    ['API: Midjourney V6', 'Midjourney（API）'],
    ['API: niji-6', 'Midjourney（API）'],
    ['API: nai-diffusion-4', 'NovelAI（API）'],
    ['API: NovelAI', 'NovelAI（API）'],
    ['API: qwen-image', 'Qwen / 万相（API）'],
    ['API: wan2.1', 'Qwen / 万相（API）'],
    ['API: 通义万相', 'Qwen / 万相（API）'],
    ['API: Runway Gen-4 Image', '其它 API'],
    ['API: ', '其它 API']
  ];
  for (const [model, expected] of cases) {
    assert.equal(classifyApiFamily(model), expected, model);
  }
});

test('Slice 4: classifySeriesFamily classifies local model series with strict word-boundary guards', () => {
  const cases = [
    ['Qwen-Image-Edit-2509', 'Qwen Image Edit'],
    ['Qwen-Image-2.1', 'Qwen Image 2.1'],
    ['qwen_2.1_bf16', 'Qwen Image 2.1'],
    ['qwen_mage_rapid-AIO', 'Qwen Image'],
    ['MOSS-Image-v1', 'MOSS Image'],
    ['osmossis_v1', '其它模型'],
    ['krea2/turbo', 'Krea 2'],
    ['kera2_v1', 'Krea 2'],
    ['animagine-xl-4.0', 'Animagine XL'],
    ['kirazuriAnima_v40', 'Anima'],
    ['AnimaYume_v1', 'Anima'],
    ['AnimaPulse_v2', 'Anima'],
    ['anima2', 'Anima'],
    ['novaAnimeAM_v6029B', 'Anima'],
    ['animaPencilXL_v500', '其它模型'],
    ['animatediff_v3', '其它模型'],
    ['animalStyle_v1', '其它模型'],
    ['MiniMax-H3-Image', 'MiniMax H3'],
    ['h3image_v1', 'MiniMax H3'],
    ['flux.2-dev', 'FLUX.2'],
    ['flux2-klein', 'FLUX.2'],
    ['flux1-dev', 'FLUX'],
    ['influx_v1', '其它模型'],
    ['z_image_turbo', 'Z-Image'],
    ['zimage', 'Z-Image'],
    ['xyzimage', '其它模型'],
    ['ponyDiffusionV6XL', 'Pony'],
    ['noobaiXL_v11', 'NoobAI'],
    ['naiXL_v1', 'NoobAI'],
    ['shadowForge_v2', 'NoobAI'],
    ['shadowNeoForge', 'NoobAI'],
    ['hassakuXLIllustrious_v21', 'Illustrious'],
    ['redLilyIllu_v10', 'Illustrious'],
    ['raehoshiIllustXL', 'Illustrious'],
    ['wai_ilv10', 'Illustrious'],
    ['oneObsession_v1', 'Illustrious'],
    ['plantMilk_v2', 'Illustrious'],
    ['miaomiaoHarem', 'Illustrious'],
    ['illusionMix_v2', '其它模型'],
    ['illustrationModel_v1', '其它模型'],
    ['samaritan3dCartoon_v40SDXL', 'SDXL'],
    ['4x-UltraSharp', '其它模型'],
    ['Qwen2.5-VL-7B-Instruct', '其它模型'],
    ['', '其它模型']
  ];
  for (const [model, expected] of cases) {
    assert.equal(classifySeriesFamily(model), expected, model);
  }
});

test('Slice 4: classifyModelFamily dispatches across NovelAI, API, and local series', () => {
  assert.equal(classifyModelFamily('NovelAI', 'NovelAI Diffusion V5 0ADF9AB7'), 'NAI V5 Full');
  assert.equal(classifyModelFamily('novelai', 'Cleaned'), 'NovelAI（未知型号）');
  assert.equal(classifyModelFamily('ComfyUI', 'API: gpt-image-1'), 'GPT Image（API）');
  assert.equal(classifyModelFamily('ComfyUI', 'Qwen-Image-2.1'), 'Qwen Image 2.1');
  assert.equal(classifyModelFamily('Automatic1111 / FORGE', 'ponyDiffusionV6XL'), 'Pony');
  assert.equal(classifyModelFamily('none', 'flux1-dev'), '');
  assert.equal(classifyModelFamily('ComfyUI', ''), '');
});

test('Slice 5: extractNovelAIModel follows Source -> Comment.source -> model_name+hash -> model -> v4_prompt -> Software -> placeholder priority', () => {
  assert.equal(
    extractNovelAIModel({
      source: 'NovelAI Diffusion V5 0ADF9AB7',
      commentData: { source: 'NovelAI Diffusion V4 37442FCA', model: 'nai-diffusion-3' },
      software: 'NovelAI Diffusion V4 79F47848'
    }),
    'NovelAI Diffusion V5 0ADF9AB7'
  );

  assert.equal(
    extractNovelAIModel({
      source: 'NovelAI',
      commentData: JSON.stringify({ source: 'NovelAI Diffusion V4.5 B5A2A797', model: 'nai-diffusion-3' }),
      software: 'NovelAI'
    }),
    'NovelAI Diffusion V4.5 B5A2A797'
  );

  assert.equal(
    extractNovelAIModel({
      commentData: { model_name: 'NovelAI Diffusion V5', model_hash: '70AB5786', model: 'ignored' }
    }),
    'NovelAI Diffusion V5 70AB5786'
  );

  assert.equal(
    extractNovelAIModel({
      commentData: { model_name: 'NovelAI Diffusion V5 70AB5786', model_hash: '70ab5786' }
    }),
    'NovelAI Diffusion V5 70AB5786'
  );

  assert.equal(
    extractNovelAIModel({
      commentData: { model: 'nai-diffusion-4-5-curated', v4_prompt: {} }
    }),
    'nai-diffusion-4-5-curated'
  );

  assert.equal(
    extractNovelAIModel({
      source: '',
      commentData: { v4_prompt: { caption: { base_caption: 'test' } } },
      software: 'NovelAI Diffusion V5 0ADF9AB7'
    }),
    'NovelAI V4+'
  );

  assert.equal(
    extractNovelAIModel({
      source: '',
      commentData: {},
      software: 'NovelAI Diffusion V5 0ADF9AB7'
    }),
    'NovelAI Diffusion V5 0ADF9AB7'
  );
  assert.equal(
    extractNovelAIModel({ source: '', commentData: {}, software: 'DiffusionModelMetaName.NAIv5 DB276663' }),
    'DiffusionModelMetaName.NAIv5 DB276663'
  );
  assert.equal(
    extractNovelAIModel({ source: '', commentData: {}, software: 'Stable Diffusion XL C1E1DE52' }),
    'Stable Diffusion XL C1E1DE52'
  );
  assert.equal(
    extractNovelAIModel({ source: '', commentData: {}, software: 'nai-diffusion-4-curated-preview' }),
    'nai-diffusion-4-curated-preview'
  );

  assert.equal(extractNovelAIModel({ source: 'Cleaned', commentData: {}, software: 'NovelAI' }), 'Cleaned');
  assert.equal(extractNovelAIModel({ source: '', commentData: {}, software: 'NovelAI' }), 'NovelAI');
  assert.equal(extractNovelAIModel({ source: 'Original scan', commentData: {}, software: 'NovelAI Diffusion V5 0ADF9AB7' }), 'NovelAI Diffusion V5 0ADF9AB7');
  assert.equal(extractNovelAIModel(), 'NovelAI');
});

test('Slice 5: extractOtherAIModel extracts A1111, JSON model_name, Civitai checkpoint, and SwarmUI linearly', () => {
  assert.equal(
    extractOtherAIModel('1girl\nNegative prompt: lowres\nSteps: 28, Sampler: Euler a, Model: "checkpoints/hassakuXLIllustrious_v21.safetensors", Seed: 42'),
    'hassakuXLIllustrious_v21'
  );
  assert.equal(
    extractOtherAIModel('Steps: 20, Model: models/unet/krea2/turbo.safetensors'),
    'krea2/turbo'
  );
  assert.equal(
    extractOtherAIModel('{"prompt": "cat", "model_name": "diffusion_models/flux/flux1-dev.safetensors"}'),
    'flux1-dev'
  );
  assert.equal(
    extractOtherAIModel('Steps: 30, Civitai resources: [{"type":"lora","modelName":"Detailer"},{"type":"checkpoint","modelName":"WAI-NSFW-illustrious-SDXL","modelVersionName":"v14.0"}]'),
    'WAI-NSFW-illustrious-SDXL v14.0'
  );
  assert.equal(
    extractOtherAIModel('Civitai resources: [{"modelVersionName":"v2","meta":{"id":1},"modelName":"Illustrious","type":"checkpoint"}]'),
    'Illustrious v2'
  );
  assert.equal(
    extractOtherAIModel('{"type":"checkpoint","modelName":"NoobAI-XL"}'),
    'NoobAI-XL'
  );
  assert.equal(
    extractOtherAIModel('{"sui_image_params": {"prompt": "girl", "model": "models/unet/z_image/turbo.safetensors", "steps": 20}}'),
    'z_image/turbo'
  );
  assert.equal(
    extractOtherAIModel('prefix {"sui_image_params":{"model":"ponyDiffusionV6XL.safetensors"}}'),
    'ponyDiffusionV6XL'
  );
  assert.equal(extractOtherAIModel('Steps: 20, Sampler: Euler'), '');
  assert.equal(extractOtherAIModel(null), '');

  const adversarial = '{' + '"type":"checkpoint",'.repeat(50000);
  const startMs = Date.now();
  assert.equal(extractOtherAIModel(adversarial), '');
  assert.ok(Date.now() - startMs < 200, 'Expected linear-time scan on adversarial checkpoint payload');
});

test('Slice 6: normalizeParamsWithModel hoists Model and Model family first and deduplicates case variants', () => {
  const original = {
    Steps: '28',
    model: 'stale-model',
    'Model Hash': 'abc123',
    'MODEL FAMILY': 'stale-family',
    Seed: '42'
  };
  const normalized = normalizeParamsWithModel(original, 'flux1-dev', 'FLUX');
  assert.deepEqual(Object.keys(normalized), ['Model', 'Model family', 'Steps', 'Model Hash', 'Seed']);
  assert.equal(normalized.Model, 'flux1-dev');
  assert.equal(normalized['Model family'], 'FLUX');
  assert.equal(original.model, 'stale-model');

  const sameFamily = normalizeParamsWithModel({ Steps: '20' }, 'SDXL', 'SDXL');
  assert.deepEqual(Object.keys(sameFamily), ['Model', 'Steps']);
  assert.equal(sameFamily.Model, 'SDXL');

  const cleared = normalizeParamsWithModel({ Steps: '20', Model: 'old', 'model family': 'oldFam' }, '', '');
  assert.deepEqual(Object.keys(cleared), ['Steps']);

  assert.deepEqual(normalizeParamsWithModel(null, 'a', 'b'), { Model: 'a', 'Model family': 'b' });
});

test('Slice 6: attachModelMetadata populates result.model, result.modelFamily, and ordered params', () => {
  const comfyResult = { format: 'ComfyUI', positive: 'p', negative: 'n', params: { Steps: '20', model: 'raw' } };
  attachModelMetadata(comfyResult, 'ComfyUI', 'models/unet/krea2/turbo.safetensors');
  assert.equal(comfyResult.model, 'krea2/turbo');
  assert.equal(comfyResult.modelFamily, 'Krea 2');
  assert.deepEqual(Object.keys(comfyResult.params), ['Model', 'Model family', 'Steps']);
  assert.equal(comfyResult.params.Model, 'krea2/turbo');
  assert.equal(comfyResult.params['Model family'], 'Krea 2');

  const civitaiResult = { format: 'Automatic1111 / FORGE', params: { Seed: '9' } };
  attachModelMetadata(civitaiResult, 'Automatic1111 / FORGE', 'Author/SDXL-Mix v1.0', { alreadyClean: true });
  assert.equal(civitaiResult.model, 'Author/SDXL-Mix v1.0');
  assert.equal(civitaiResult.modelFamily, 'SDXL');
  assert.deepEqual(Object.keys(civitaiResult.params), ['Model', 'Model family', 'Seed']);

  const apiResult = { format: 'ComfyUI', params: { Steps: '1' } };
  attachModelMetadata(apiResult, 'ComfyUI', 'API: openai/gpt-image-1');
  assert.equal(apiResult.model, 'API: openai/gpt-image-1');
  assert.equal(apiResult.modelFamily, 'GPT Image（API）');

  const sdxlResult = { format: 'ComfyUI', params: { Steps: '25' } };
  attachModelMetadata(sdxlResult, 'ComfyUI', 'checkpoints/SDXL.safetensors');
  assert.equal(sdxlResult.model, 'SDXL');
  assert.equal(sdxlResult.modelFamily, 'SDXL');
  assert.deepEqual(Object.keys(sdxlResult.params), ['Model', 'Steps']);

  const emptyResult = { format: 'ComfyUI', params: { Steps: '10', Model: 'stale' } };
  attachModelMetadata(emptyResult, 'ComfyUI', '');
  assert.equal(emptyResult.model, '');
  assert.equal(emptyResult.modelFamily, '');
  assert.deepEqual(Object.keys(emptyResult.params), ['Steps']);

  assert.equal(attachModelMetadata(null, 'ComfyUI', 'flux1-dev'), null);
});

test('Slice 6: UMD script exposes window.EagleMVAIModelMetadata in browser context', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'ai-model-metadata.js'), 'utf8');
  const windowObj = {};
  const context = vm.createContext({ window: windowObj, globalThis: windowObj });
  vm.runInContext(source, context);
  const exposed = windowObj.EagleMVAIModelMetadata;
  assert.ok(exposed && typeof exposed === 'object');
  assert.equal(typeof exposed.truncateModelName, 'function');
  assert.equal(typeof exposed.cleanMainModelName, 'function');
  assert.equal(typeof exposed.classifyModelFamily, 'function');
  assert.equal(typeof exposed.extractNovelAIModel, 'function');
  assert.equal(typeof exposed.extractOtherAIModel, 'function');
  assert.equal(typeof exposed.orderedParamEntries, 'function');
  assert.equal(typeof exposed.normalizeParamsWithModel, 'function');
  assert.equal(typeof exposed.attachModelMetadata, 'function');
  assert.equal(Object.keys(exposed.NAI_HASH_FAMILIES).length, 33);
});

test('Review Fix Slice 1: truncateModelName and orderedParamEntries keep Model/Model family ahead of integer-index keys', () => {
  assert.equal(truncateModelName('  flux1-dev  '), 'flux1-dev');
  assert.equal(truncateModelName(`${'a'.repeat(79)}😀`).length, 79);
  assert.equal(truncateModelName(`${'a'.repeat(85)}`).length, 80);

  const entries = orderedParamEntries(
    { '1': 'firstNumeric', '0': 'zeroNumeric', Steps: '28', steps: '99', model: 'stale', 'MODEL FAMILY': 'staleFam', Seed: '42' },
    'flux1-dev',
    'FLUX'
  );
  assert.deepEqual(entries, [
    ['Model', 'flux1-dev'],
    ['Model family', 'FLUX'],
    ['0', 'zeroNumeric'],
    ['1', 'firstNumeric'],
    ['Steps', '28'],
    ['Seed', '42']
  ]);

  assert.deepEqual(orderedParamEntries({ '1': 'only' }, 'SDXL', 'SDXL'), [
    ['Model', 'SDXL'],
    ['1', 'only']
  ]);
  assert.deepEqual(orderedParamEntries({ '1': 'only', Model: 'old', 'model family': 'old' }, '', ''), [
    ['1', 'only']
  ]);
  assert.deepEqual(orderedParamEntries(null, 'a', ''), [['Model', 'a']]);
});
