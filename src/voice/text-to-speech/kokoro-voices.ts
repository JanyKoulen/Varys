/**
 * Speaker IDs of the Kokoro v1.0 multi-language model, in voices.bin order. The prefix encodes
 * language and gender: a = American English, b = British English, e = Spanish, f = French,
 * h = Hindi, i = Italian, j = Japanese, p = Brazilian Portuguese, z = Mandarin.
 */
export const kokoroVoices: readonly string[] = [
  "af_alloy",
  "af_aoede",
  "af_bella",
  "af_heart",
  "af_jessica",
  "af_kore",
  "af_nicole",
  "af_nova",
  "af_river",
  "af_sarah",
  "af_sky",
  "am_adam",
  "am_echo",
  "am_eric",
  "am_fenrir",
  "am_liam",
  "am_michael",
  "am_onyx",
  "am_puck",
  "am_santa",
  "bf_alice",
  "bf_emma",
  "bf_isabella",
  "bf_lily",
  "bm_daniel",
  "bm_fable",
  "bm_george",
  "bm_lewis",
  "ef_dora",
  "em_alex",
  "ff_siwis",
  "hf_alpha",
  "hf_beta",
  "hm_omega",
  "hm_psi",
  "if_sara",
  "im_nicola",
  "jf_alpha",
  "jf_gongitsune",
  "jf_nezumi",
  "jf_tebukuro",
  "jm_kumo",
  "pf_dora",
  "pm_alex",
  "pm_santa",
  "zf_xiaobei",
  "zf_xiaoni",
  "zf_xiaoxiao",
  "zf_xiaoyi",
  "zm_yunjian",
  "zm_yunxi",
  "zm_yunxia",
  "zm_yunyang",
];

export function kokoroSpeakerId(voice: string): number {
  const id = kokoroVoices.indexOf(voice);
  if (id === -1) {
    throw new Error(`Unknown Kokoro voice "${voice}". Try "af_heart", "am_michael" or "bf_emma".`);
  }
  return id;
}
