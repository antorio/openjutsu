"""Writes workflows/wan.api.json, Openjutsu's person swap with Wan 2.2 Animate in its replacement mode.

Comfy's own Wan 2.2 Animate template (Comfy-Org/workflow_templates, templates/video_wan2_2_14B_animate.json): DWPose
draws the faces and the bodies, the character area is blacked out of the background in 32 px blocks, and Wan 2.2
Animate with the LightX2V and relight LoRAs makes the video at 16 fps, 77 frames a window, each window after the first
continuing from the last 5 frames of the one before. Openjutsu's changes:
  - SAM 3.1 tracks the person instead of the template's points and SAM 2, and Openjutsu Main Person Mask keeps the main
    person over the whole part, including after SAM lost and found them again; the mask then grows by the mask margin.
  - The character picture is fitted whole into the frame on white. WanAnimateToVideo scales its reference to the frame
    with a centre crop, which cut a portrait down to its torso in Kawarimi's tests (docs/RENDER.md there).
  - The frames load at the render size, and the result keeps the part's own soundtrack.
This file holds window 1 only; lib/wan.ts adds the others (ids w2_…, w3_…), sets the sizes and lengths, and joins the
windows in "Join the windows". Needs comfyui_controlnet_aux (DWPose), ComfyUI-KJNodes, ComfyUI-VideoHelperSuite,
comfyui-h3-oneclick-swap (person_mask) and Openjutsu's own nodes (custom_nodes/ComfyUI-Openjutsu).
usage: python openjutsu_wan_build.py
"""
import json
from pathlib import Path

g = {}
def node(i, cls, title, **inputs):
    g[i] = {"inputs": inputs, "class_type": cls, "_meta": {"title": title}}
    return [i, 0]

# The template's negative prompt, as it is.
NEGATIVE = ("色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，"
            "画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走")
pose = dict(resolution=480, bbox_detector="yolox_l.onnx", pose_estimator="dw-ll_ucoco_384_bs5.torchscript.pt", scale_stick_for_xinsr_cn="disable")

node("1", "VHS_LoadVideo", "Source video", video="", force_rate=16, custom_width=0, custom_height=0, frame_load_cap=0,
     skip_first_frames=0, select_every_nth=1, format="None")
node("2", "ImageScale", "Frames at the render size", upscale_method="lanczos", width=832, height=480, crop="center", image=["1", 0])
node("3", "LoadImage", "Picture 1", image="")
node("4", "ResizeAndPadImage", "Character fitted into the frame", target_width=832, target_height=480, padding_color="white",
     interpolation="lanczos", image=["3", 0])
node("5", "CheckpointLoaderSimple", "SAM 3.1", ckpt_name="sam3.1_multiplex_fp16.safetensors")
node("6", "CLIPTextEncode", "SAM: what to replace", text="person", clip=["5", 1])
node("7", "SAM3_VideoTrack", "SAM 3.1 track every person", detection_threshold=0.35, max_objects=0, detect_interval=1,
     images=["2", 0], model=["5", 0], conditioning=["6", 0])
node("8", "OpenjutsuMainPersonMask", "Main person (+ headroom)", headroom=0.1, hold_frames=2, overlap=0.1, track_data=["7", 0])
node("9", "GrowMaskWithBlur", "Grow mask", expand=34, incremental_expandrate=0, tapered_corners=True, flip_input=False,
     blur_radius=0, lerp_alpha=1, decay_factor=1, fill_holes=True, mask=["8", 0])
node("10", "BlockifyMask", "Character area in 32 px blocks", block_size=32, masks=["9", 0])
node("11", "DrawMaskOnImage", "Background (character area blacked out)", color="0, 0, 0", image=["2", 0], mask=["10", 0])
node("12", "DWPreprocessor", "DWPose: faces", detect_hand="disable", detect_body="disable", detect_face="enable", image=["2", 0], **pose)
node("13", "DWPreprocessor", "DWPose: bodies and hands", detect_hand="enable", detect_body="enable", detect_face="disable", image=["2", 0], **pose)
node("14", "UNETLoader", "Wan 2.2 Animate", unet_name="wan2.2_animate_14B_int8_convrot.safetensors", weight_dtype="default")
node("15", "LoraLoaderModelOnly", "LightX2V speed LoRA", lora_name="lightx2v_I2V_14B_480p_cfg_step_distill_rank64_bf16.safetensors",
     strength_model=1, model=["14", 0])
node("16", "LoraLoaderModelOnly", "Relight LoRA", lora_name="wan2.2_animate_14B_relight_lora_bf16.safetensors", strength_model=1, model=["15", 0])
node("17", "ModelSamplingSD3", "Model sampling", shift=8, model=["16", 0])
node("18", "CLIPLoader", "Wan text encoder", clip_name="umt5_xxl_fp8_e4m3fn_scaled.safetensors", type="wan", device="default")
node("19", "CLIPTextEncode", "Prompt", text="The character moves naturally in the scene.", clip=["18", 0])
node("20", "CLIPTextEncode", "Negative prompt", text=NEGATIVE, clip=["18", 0])
node("21", "VAELoader", "Wan VAE", vae_name="wan_2.1_vae.safetensors")
node("22", "CLIPVisionLoader", "CLIP vision", clip_name="clip_vision_h.safetensors")
node("23", "CLIPVisionEncode", "CLIP vision of the character", crop="none", clip_vision=["22", 0], image=["3", 0])

node("w1_anim", "WanAnimateToVideo", "Wan: window inputs", width=832, height=480, length=77, batch_size=1, continue_motion_max_frames=5,
     video_frame_offset=0, positive=["19", 0], negative=["20", 0], vae=["21", 0], clip_vision_output=["23", 0], reference_image=["4", 0],
     face_video=["12", 0], pose_video=["13", 0], background_video=["11", 0], character_mask=["10", 0])
node("w1_sample", "KSampler", "Wan: generate the window", seed=0, steps=6, cfg=1, sampler_name="euler", scheduler="simple", denoise=1,
     model=["17", 0], positive=["w1_anim", 0], negative=["w1_anim", 1], latent_image=["w1_anim", 2])
node("w1_trim", "TrimVideoLatent", "Wan: drop the reference frame", samples=["w1_sample", 0], trim_amount=["w1_anim", 3])
node("w1_decode", "VAEDecode", "Wan: decode the window", samples=["w1_trim", 0], vae=["21", 0])
node("w1_frames", "ImageFromBatch", "Wan: new frames of the window", batch_index=["w1_anim", 4], length=4096, image=["w1_decode", 0])

node("30", "BatchImagesNode", "Join the windows", **{"images.image0": ["w1_frames", 0]})
node("31", "ImageFromBatch", "The part's frames", batch_index=0, length=["1", 1], image=["30", 0])
node("32", "VHS_VideoCombine", "Swapped video", frame_rate=16, loop_count=0, filename_prefix="openjutsu_wan/wan", format="video/h264-mp4",
     pix_fmt="yuv420p", crf=19, save_metadata=False, trim_to_audio=False, pingpong=False, save_output=True, images=["31", 0], audio=["1", 2])
node("33", "ImageFromBatch", "Preview frame", batch_index=0, length=1, image=["11", 0])
node("34", "PreviewImage", "Regenerated area (black)", images=["33", 0])

out = Path(__file__).resolve().parents[1] / "wan.api.json"
out.write_text(json.dumps(g, indent=2, ensure_ascii=False) + "\n")
print(f"wrote {out} ({len(g)} nodes)")
