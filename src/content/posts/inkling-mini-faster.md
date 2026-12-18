---
title: I Tried to Make Inkling-2-Mini Faster on a 3080. The Kernels Were Not the Problem.
date: 2026-12-18
summary: "Weeks of CUDA kernel tuning on a hybrid MoE model, measured honestly: real wins in isolation, nothing end to end, one misleading benchmark, and the actual lever hiding where the roofline said it would be."
tags:
  - llm
  - cuda
  - inference
  - optimization
---

*This is a post about spending weeks on kernel optimizations that did not work, why they were never going to work, and what did. I write it down because the failure taught me more than the win.*

The setup: an RTX 3080 with 10 GB of VRAM, and Inkling-2-Mini — a hybrid mixture-of-experts model with linear-attention-style recurrent layers — quantized to Q2_K_S, about 7.4 GiB of weights. I run it through a heavily patched llama.cpp. The goal: decode speed. Tokens per second, single user, small batch.

Credit where due: Nabil Omi's [(Jam 1/3) A primer on GPUs and kernel optimization](https://www.nabo.dev/blogs/kernel-primer/) gave me the frame for everything below. It's the best single piece I know on data types, memory hierarchies, warp scheduling, and roofline analysis for LLM inference. He wrote it after spending ten months building a JAX framework. I read it and thought *time to go tune some kernels*. His primer contains the exact warning that should have stopped me. I read past it.

## The number that should have stopped me

Decode in a large model is memory-bound: every token you generate reads essentially all of the weights once. On paper:

- 7.4 GiB of weights per token
- ~760 GB/s of memory bandwidth on this card
- so ~10.5 ms per token, a ceiling of about **95 tokens/second**

I measured decode at **86.7 t/s** — 91% of the roofline. The GPU already spends almost all of its time doing the one thing nobody can optimize away: moving weights from DRAM onto the chip.

Nabil's primer says this plainly: near the roofline, the only lever left is fewer bytes, not faster math. I knew this. I measured it. Then I spent weeks tuning kernels anyway, because kernels are fun and arithmetic is humbling.

## What I actually built

The model's recurrent layers run a chain of small ops per layer: update a short-convolution state, normalize, gate. Lots of little kernels, each a few microseconds, launch overhead stacked on launch overhead. That looks like catnip for fusion. Here's what I wrote, because the code is the part I'm still happy with.

**1. A fused conv-state kernel.** The un-fused graph does six ops for one convolution step: concat the window with the new column, copy the state, transpose, make contiguous, convolve, apply SiLU. My kernel does it all in registers with a circular buffer — the trick is that the store can write the window columns *after* you read them, so one launch reads state, convolves, and writes the new state back:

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

// ...then the same threads store the rolled window back over the old state
```

**2. A prologue fusion for the gated delta net.** Five separate elementwise ops — RMS-norm on k, RMS-norm on q, the qk scale, the beta sigmoid, the alpha softplus — folded into the main recurrence kernel as a template flag, so they run in the same registers that then do the state update:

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

**3. An add+RMSNorm fusion**, because every layer does `norm(x + residual)` and that's two passes over the row when one suffices:

```cpp
// dst = rms_norm(x + y), vectorized by float4 when alignment allows
const float4 a = x4[i];
const float4 b = y4[i];
tmp += s0*s0 + s1*s1 + s2*s2 + s3*s3;
// block-reduce once, then write scale*(a+b) in the same launch
```

**4. depth_mix tuning.** The stack-row accumulator is a fixed-size array sitting in registers/local memory; I made the max a template parameter so small stacks instantiate smaller kernels, and bumped the block size:

```cpp
// MAX bounds the stack row array; B <= 8 instantiates a smaller kernel
template <int block_size, int VEC, int MAX>
static __global__ void depth_mix_f32(...)
```

The work was genuinely correct. Unit tests pass: fusion fires in 14 of 16 cases on the conv path, 8 of 10 on the prologue, numerics match the CPU backend exactly. In isolation, each fused kernel beats the chain it replaces.

End to end? Nothing. Not a measurable token per second.

The arithmetic explains why. These recurrent-state kernels cost a few percent of the ~11.5 ms token time; the other ~91% is the model reading its own MoE expert weights from DRAM. Shave microseconds off the few percent, leave the 91% untouched, and your win drowns in the noise floor. The kernels aren't slow. They just don't matter.

## The benchmark that lied to me

I confess the exact way I fooled myself, because it's the easiest mistake in performance work. My first A/B showed the patched build **+14.7% faster** at decode: 75.81 t/s stable vs 86.98 t/s patched. I nearly wrote the victory post that week.

Then I checked the commits. The "stable" binary was **244 commits behind** the patched one. Upstream llama.cpp had drifted; I was benchmarking someone else's work. The fair comparison — same commit, patch on vs off — told the truth:

| run | pp512 t/s | tg128 t/s |
| --- | ---: | ---: |
| stable 1 | 1991.58 | 85.94 |
| stable 2 | 2005.15 | 87.08 |
| patched 1 | 2001.48 | 86.70 |
| patched 2 | 1993.79 | 86.68 |

The averages differ by +0.18 t/s. The *run-to-run noise on the same binary* is 1.14 t/s. My patch is six times smaller than the noise floor.

One more number for scale, the most useful thing I measured: turn off all the fusion passes that shipped before mine, and decode drops to 64.49 t/s. So upstream's fusions are worth +34%. Mine sit inside noise on top of them.

## The other ideas that also failed

Negative results are the point of this post, so for completeness:

- **MoE expert-major rewrite.** I rewrote the expert matmul to deduplicate expert ids in shared memory, one block per unique expert. Slower: it serializes tokens inside a warp, so the slowest block dominates. 75 µs became 220 µs on the densest expert type. Reverted.
- **`mmq_few` tensor-core path.** Doesn't support this model's MoE quant types (IQ2_XXS, IQ1_S, Q2_K). Dead by construction — the dispatch always falls back.
- **`rows_per_block` tuning.** 290.9 vs 288.6 t/s on a probe benchmark. A wash. Reverted.
- **A black-box fine-tuning side quest.** I built a gradient-free tuner — simulated annealing over low-rank weight factorizations, perplexity as the loss, no backprop, base model stays quantized. The plumbing works. The tuning barely moves anything: a validation-gated loop I ran afterward probes each tensor's sensitivity before spending search budget on it, and the late-layer attention tensors came back ~100× less responsive than early ones. Parked, possibly forever.

## What actually worked

The roofline told me all along: the lever is **fewer bytes per token**, not faster kernels. Inkling-2-Mini ships a companion draft model — a small 5-layer block-diffusion model (DFlash2) that drafts several tokens per step. Speculative decoding: the draft proposes, the big model verifies all the candidates in one parallel pass, and accepted tokens cost a fraction of a full read of the weights.

Same prompt, same everything, greedy:

| setup | generation t/s |
| --- | ---: |
| no draft | 71.3 |
| DFlash2 draft, Q8_0, up to 7 tokens | 158.1 |

The single largest speedup I've ever gotten from anything, and it involved zero kernel work. Well — almost zero. Verification reads a different MoE expert per column, so a wide verify batch costs 2–3× a normal decode step, and weak prompts waste that on drafts that get rejected. I fixed that in the server with an adaptive draft length: an exponential moving average of recent acceptance rates decides how far to speculate. After that fix, sustained numbers land around 95–160 t/s depending on the prompt — on a model that decodes at 86.5 without speculation.

## What I actually learned

1. **Do the roofline arithmetic before writing any code.** Ten minutes of arithmetic correctly predicted the outcome of weeks of work.
2. **A kernel that's faster only in isolation shouldn't ship.** If the end-to-end number doesn't move, the optimization is a maintenance cost wearing a costume.
3. **A/B against the same commit.** "Stable" builds rot. My first +14.7% was 244 commits of upstream drift wearing my patch's costume.
4. **The noise floor is a measurement.** Run the unchanged binary twice. If the spread exceeds the delta, there is no delta.
5. **Listen to the references you cite.** Nabil's primer spends its second half explaining exactly why decode-phase inference is bandwidth-bound and which levers remain. I read it, nodded along, then spent weeks learning the same thing the expensive way. Go read his instead of repeating me.

The kernel patches still sit in my tree. The tests are genuinely useful, and on a different workload — longer context, bigger batch, a model where recurrent-state kernels dominate — they might even matter. On this machine, with this model, the honest answer was in the arithmetic all along: at 91% of the memory roofline, I was never going to fuse my way out.
