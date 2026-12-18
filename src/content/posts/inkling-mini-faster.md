---
title: I Tried to Make Inkling-2-Mini Faster on a 3080. The Kernels Were Not the Problem.
date: 2026-12-18
summary: "I spent weeks writing CUDA kernels for a hybrid MoE model. Every one of them worked. None of them mattered. Here's the code, the failure, and the thing that actually doubled my tokens per second."
tags:
  - llm
  - cuda
  - inference
  - optimization
---

Here's a story about spending weeks writing CUDA kernels that did absolutely nothing for me, and the one afternoon of work that doubled my inference speed. I'm writing it down so you don't have to repeat it. Also because it's a little funny, in retrospect.

The patient: Inkling-2-Mini, a hybrid mixture-of-experts model with linear-attention-style recurrent layers, quantized down to Q2_K_S — about 7.4 GiB of weights. The machine: my RTX 3080, 10 GB of VRAM, nothing special. The runtime: a heavily patched llama.cpp. The goal: decode speed. Tokens per second. More of them.

Before we start, credit where it's due: Nabil Omi wrote [(Jam 1/3) A primer on GPUs and kernel optimization](https://www.nabo.dev/blogs/kernel-primer/), the best single piece I know on GPU memory hierarchies and roofline analysis for LLM inference. I read it, loved it, and then proceeded to ignore its central lesson for several weeks. Hold that thought.

## The arithmetic I chose to ignore

Decode is memory-bound. Every token the model generates has to read basically all of the weights once. Do the math with me:

- 7.4 GiB of weights per token
- ~760 GB/s of memory bandwidth on this card
- so ~10.5 ms per token, ceiling of roughly **95 tokens/second**

I measured my decode at **86.7 t/s**. That's 91% of the memory roofline. The GPU already spends almost all of its time doing the one thing nobody can optimize away — hauling weights out of DRAM.

A reasonable person stops here. Nabil's primer literally says: near the roofline, the lever is *fewer bytes*, not faster math. I did not stop here. Kernels are fun, arithmetic is humbling, and I had fusion fever.

## So I wrote a bunch of kernels anyway

The model's recurrent layers run a chain of tiny ops per layer: update a short-convolution state, normalize, gate. Lots of little kernels, a few microseconds each, launch overhead on launch overhead. If you've ever looked at a profile like that, you know the feeling — it *begs* to be fused. Here's what I actually wrote. The code is the part I'm still happy with.

**One: a fused conv-state kernel.** The un-fused graph burns six ops on one convolution step — concat the window with the new column, copy state, transpose, make contiguous, convolve, SiLU. My kernel does it all in registers with a circular buffer. The trick that makes it legal: the store can overwrite the window columns only *after* you read them, so a single launch gets to read the state, convolve, and write the rolled window back:

```cpp
// ssm_conv_state_f32: conv + SiLU + state store in one launch.
// column k of [window | x] is read from wherever it actually lives
float win[d_conv - 1];
#pragma unroll
for (size_t j = 0; j < d_conv - 1; j++) {
    const int64_t jc = args.cols ? args.cols[bidx * args.cols_ss + j] : j;
    win[j] = s_seq[jc * args.state_sj];   // read the window first
}

const auto col = [&](const int64_t k) -> float {
    return k < (int64_t) d_conv - 1 ? win[k]
                                    : x_seq[(k - ((int64_t) d_conv - 1)) * args.x_st];
};

for (int64_t i = 0; i < n_t; i++) {
    float sumf = 0.0f;
    if (i == 0) {
        for (size_t j = 0; j < d_conv; j++) x[j] = col(j);
    } else {
        x[(i - 1) % d_conv] = col(i + d_conv - 1);  // circular window
    }
#pragma unroll
    for (size_t j = 0; j < d_conv; j++) {
        sumf += x[(i + j) % d_conv] * w[j];
    }
    y_block[i * stride_y + tid] = ggml_cuda_op_silu_single(sumf);
}

// then the same threads store the rolled window back over the old state
```

**Two: a prologue fusion for the gated delta net.** Five separate elementwise ops — RMS-norm on k, RMS-norm on q, the qk scale, the beta sigmoid, the alpha softplus — folded into the main recurrence kernel as a template flag. They run in the same registers that then do the state update, so the intermediates never touch memory:

```cpp
if constexpr (prologue) {
    // each step rounds as the op it stands for
    const float scale_k = gdn_rms_norm_scale(k_t, lane, rep.eps);
    const float scale_q = gdn_rms_norm_scale(q_t, lane, rep.eps);
#pragma unroll
    for (int r = 0; r < rows_per_lane; r++) {
        k_reg[r]  = scale_k * k_reg[r] * rep.qk_scale;
        q_reg[r]  = scale_q * q_reg[r] * rep.qk_scale;
    }
    beta_val = 1.0f / (1.0f + expf(-beta_val));             // the sigmoid op
    const float alpha = g_log + rep.dt[h_idx];
    g_log = ((alpha > 20.0f) ? alpha : log1pf(expf(alpha))) * rep.a[h_idx];
}
```

**Three: an add+RMSNorm fusion.** Every layer does `norm(x + residual)`, which is two passes over the row when one will do:

```cpp
// dst = rms_norm(x + y), vectorized by float4 when alignment allows
const float4 a = x4[i];
const float4 b = y4[i];
tmp += s0*s0 + s1*s1 + s2*s2 + s3*s3;
// block-reduce once, then write scale*(a+b) in the same launch
```

**Four: depth_mix tuning.** The stack-row accumulator is a fixed-size array in registers, so I templated the max — small stacks now instantiate smaller kernels — and bumped the block size:

```cpp
// MAX bounds the stack row array; B <= 8 instantiates a smaller kernel
template <int block_size, int VEC, int MAX>
static __global__ void depth_mix_f32(...)
```

And look — the work was *correct*. Unit tests pass. Fusion fires in 14 of 16 cases on the conv path, 8 of 10 on the prologue. Numerics match the CPU backend exactly. Each fused kernel, timed in isolation, beats the chain it replaced.

End to end? Nothing. Zero. Not one measurable token per second.

Go back to the arithmetic. These recurrent-state kernels cost a few percent of the ~11.5 ms token time. The other ~91% is the model reading its own expert weights out of DRAM, which no kernel fusion will ever speed up. I shaved microseconds off the small slice and left the big slice untouched, so the win evaporated. The kernels aren't slow. They're irrelevant. There's a difference and it stings.

## Everything else that failed, briefly

Negative results are the point of this post, so let's speedrun the rest:

- **MoE expert-major rewrite.** I rewrote the expert matmul to deduplicate expert ids in shared memory, one block per unique expert. Slower. It serializes tokens inside a warp, so the slowest block dominates. 75 µs became 220 µs on the densest expert type. Reverted.
- **`mmq_few` tensor-core path.** Doesn't support this model's quant types. Dead by construction — the dispatch always falls back. I spent a non-trivial amount of time confirming this.
- **`rows_per_block` tuning.** 290.9 vs 288.6 t/s on a probe bench. A wash. Reverted.
- **A black-box fine-tuning side quest.** I built a gradient-free tuner — simulated annealing over low-rank weight factorizations, perplexity as the loss, no backprop, the quantized model stays quantized. Plumbing works great. Tuning barely moves anything: when I built a loop that probes each tensor's sensitivity before spending search budget on it, the late-layer attention tensors came back ~100× less responsive than the early ones. Parked, possibly forever.

## What actually worked

Remember the arithmetic? Fewer bytes per token. The whole time, the answer was sitting in that equation.

Inkling-2-Mini ships a companion draft model — a tiny 5-layer block-diffusion thing (DFlash2) that drafts several tokens per step. That's speculative decoding: the little model proposes a handful of tokens, the big model verifies all of them in one parallel pass, and whatever the draft got right costs a fraction of a full read of the weights. Bytes per token drops. That's the lever.

Same prompt, same everything, greedy decoding:

| setup | generation t/s |
| --- | ---: |
| no draft | 71.3 |
| DFlash2 draft, Q8_0, up to 7 tokens | 158.1 |

The single biggest speedup I've ever gotten from anything, and it involved zero kernel work. I almost felt cheated.

Almost — because it wasn't entirely free. Verification reads a different MoE expert per column, so a wide verify batch costs 2–3× a normal decode step, and weak drafts waste that on tokens that get rejected. I fixed it in the server with an adaptive draft length: an exponential moving average of recent acceptance rates decides how far to speculate. After that, sustained numbers land around 95–160 t/s depending on the prompt, on a model that decodes at 86.5 without speculation. That's real, usable speed.

## What I learned, so you don't have to

1. **Do the roofline arithmetic before writing any code.** Ten minutes of math correctly predicted the outcome of weeks of work. I had the answer key the whole time.
2. **A kernel that's faster only in isolation shouldn't ship.** If the end-to-end number doesn't move, your optimization is a maintenance cost wearing a costume.
3. **Benchmark noise is a measurement, not an inconvenience.** Run the unchanged binary twice. If the spread between identical runs exceeds your delta, you don't have a delta.
4. **Listen to the references you cite.** Nabil's primer spends its entire second half explaining why decode is bandwidth-bound and what levers that leaves. I read it, nodded along, and learned nothing until I re-derived it the expensive way. Go read his post instead of finishing mine.

The kernel patches are still in my tree. The tests are genuinely useful, and on some other workload — longer context, bigger batches, a model where the recurrent kernels actually dominate — maybe they'd pay rent. On this machine, with this model, at 91% of the memory roofline, I was never going to fuse my way out. The math knew. Now you do too.
