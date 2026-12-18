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

*This is a post about spending weeks on kernel optimizations that did not work, why they were never going to work, and what did. I am writing it down because the failure mode is more instructive than the win.*

The setup: an RTX 3080 with 10 GB of VRAM, and Inkling-2-Mini — a hybrid mixture-of-experts model with linear-attention-style recurrent layers — quantized to Q2_K_S, about 7.4 GiB of weights. I run it through a heavily patched llama.cpp. The goal was decode speed: tokens per second, single user, small batch.

Credit where it is due: the frame for everything below came from Nabil Omi's [(Jam 1/3) A primer on GPUs and kernel optimization](https://www.nabo.dev/blogs/kernel-primer/), which is the best single piece I know on data types, memory hierarchies, warp scheduling, and the roofline model applied to LLM inference. He wrote it after spending ten months building a JAX framework; I read it and thought *time to go tune some kernels*. His primer even contains the exact warning that should have stopped me. I read past it.

## The number that should have stopped me

Decode in a large model is memory-bound: every token generated has to read essentially all of the weights once. On paper:

- 7.4 GiB of weights per token
- ~760 GB/s of memory bandwidth on this card
- therefore ~10.5 ms per token, i.e. a ceiling of about **95 tokens/second**

Measured decode: **86.7 t/s**. That is 91% of the memory-bandwidth roofline. The GPU is already spending almost all of its time doing the one thing that cannot be optimized away: moving weights from DRAM to the chip.

Nabil's primer says this plainly: when you are near the roofline, the only lever left is fewer bytes, not faster math. I knew this. I measured it. And then I spent weeks tuning kernels anyway, because kernels are fun and the math is humbling.

## What I built anyway

The model's recurrent layers (gated delta net and friends) run a chain of small operations per layer: a short convolution state update, normalization, gating. Lots of little kernels, each a few microseconds, lots of launch overhead. This looks like catnip for fusion. I wrote:

- a fused SSM convolution-state kernel (concat + store + conv + SiLU in one launch)
- a fused prologue kernel for the gated delta net (norms, scale, softplus, sigmoid, in one)
- an add+RMSNorm fusion
- template tuning for the depthwise conv kernel, bounding the stack accumulator
- a heuristic to batch short convolution runs across split sequences

And the work was genuinely correct. The unit tests pass: fusion selection fires in 14 of 16 cases for the conv path, 8 of 10 for the prologue, numerics match the CPU backend, identity tests pass. In isolation, each fused kernel is faster than the chain it replaces.

End to end: nothing. No measurable difference in tokens per second.

The reason is the arithmetic above. The recurrent-state kernels are a few percent of the ~11.5 ms token time; the rest is reading MoE expert weights. Shaving microseconds off a few percent of the step, when the other ~91% is immutable memory traffic, is invisible. It is not that the kernels are slow. It is that they do not matter.

## The benchmark that lied to me

I should confess the exact way I fooled myself, because it is the easiest mistake in performance work. My first A/B comparison showed the patched build **+14.7% faster** at decode: 75.81 t/s stable vs 86.98 t/s patched. I nearly wrote the victory post that week.

Then I looked at the commits. The "stable" binary was **244 commits behind** the patched one. The delta was upstream llama.cpp drift, not my patch. The fair comparison — same commit, patch on vs off — told the truth:

| run | pp512 t/s | tg128 t/s |
| --- | ---: | ---: |
| stable 1 | 1991.58 | 85.94 |
| stable 2 | 2005.15 | 87.08 |
| patched 1 | 2001.48 | 86.70 |
| patched 2 | 1993.79 | 86.68 |

Averages differ by +0.18 t/s. The *run-to-run noise* on the same binary is 1.14 t/s. The patch is six times smaller than the noise floor.

One more number for scale, because it is the most useful thing I measured: turning off *all* of the upstream fusion passes (not mine, the pre-existing ones) drops decode to 64.49 t/s. The fusion work that came before me is worth +34%. My additions sit inside noise on top of it.

## The other ideas that also failed

For completeness, because negative results are the point of this post:

- **MoE expert-major rewrite**: I rewrote the expert matmul to deduplicate expert ids in shared memory, one block per unique expert. Slower — it serializes tokens inside a warp, so the slowest block dominates. 75 µs became 220 µs on the densest expert type. Reverted.
- **`mmq_few` tensor-core path**: does not support this model's MoE quant types (IQ2_XXS, IQ1_S, Q2_K), so the dispatch always falls back. Dead end by construction.
- **`rows_per_block` tuning**: 290.9 vs 288.6 t/s on a probe benchmark. A wash. Reverted.
- **A black-box fine-tuning side quest**: I built a gradient-free tuning scaffold (simulated annealing over low-rank weight factorizations, perplexity as the loss — no backprop, the base model stays quantized). The plumbing all works, which taught me nothing about speed. And the tuning itself barely moves: a validation-gated loop I ran afterward probed each attention tensor's sensitivity first, and the late-layer ones turned out ~100× less responsive to perturbation than early ones. The loss mass lives in control tokens, which attention weights barely reach. Parked, possibly forever.

## What actually worked

The roofline said it all along: the lever is **fewer bytes per token**, not faster kernels. Inkling-2-Mini ships a companion draft model — a small 5-layer block-diffusion model (DFlash2) that drafts several tokens per step. Speculative decoding: the draft proposes, the big model verifies in parallel, accepted tokens cost a fraction of a full pass.

Same prompt, same everything, greedy decoding:

| setup | generation t/s |
| --- | ---: |
| no draft | 71.3 |
| DFlash2 draft, Q8_0, up to 7 tokens | 158.1 |

That is the single largest speedup I have ever gotten from anything, and it involved zero kernel work. (Well — almost zero. The catch is that verification reads a different MoE expert per column, so a wide verify batch costs 2–3× a normal decode step, and weak prompts waste that on rejected drafts. The fix was an adaptive draft length in the server: an exponential moving average of recent acceptance rates decides how far to speculate. Sustained numbers after that: roughly 95–160 t/s depending on the prompt, on a model that decodes at 86.5 without speculation.)

## What I actually learned

1. **Do the roofline arithmetic before writing any code.** It took ten minutes and correctly predicted the outcome of weeks of work.
2. **A kernel that is faster only in isolation should not ship.** If the end-to-end number does not move, the optimization is a maintenance cost wearing a costume.
3. **A/B comparisons need the same commit.** "Stable" builds rot. The first +14.7% was 244 commits of upstream drift wearing my patch's costume.
4. **The noise floor is a measurement.** Run the unchanged binary twice. If the spread exceeds the delta, there is no delta.
5. **Listen to the references you cite.** Nabil's primer spends its whole second half explaining exactly why decode-phase inference is bandwidth-bound and what levers remain. I read it, nodded along, and then spent weeks learning the same thing the expensive way. Consider this post my penance — go read his instead of repeating me.

The kernel patches are still in the tree. The tests are genuinely useful, and maybe on a different model — longer context, bigger batch, a workload where recurrent-state kernels dominate — they would matter. On this machine, with this model, the honest answer was already in the arithmetic: at 91% of the memory roofline, there was never anything to fuse my way out of.
