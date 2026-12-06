#pragma once
#include <stdbool.h>
#include <stdint.h>

typedef struct VoiceBarHotkeyAtomic VoiceBarHotkeyAtomic;
VoiceBarHotkeyAtomic *VoiceBarHotkeyAtomicCreate(uint32_t value);
void VoiceBarHotkeyAtomicDestroy(VoiceBarHotkeyAtomic *state);
uint32_t VoiceBarHotkeyAtomicLoad(const VoiceBarHotkeyAtomic *state);
void VoiceBarHotkeyAtomicStore(VoiceBarHotkeyAtomic *state, uint32_t value);
void VoiceBarHotkeyAtomicSetBits(VoiceBarHotkeyAtomic *state, uint32_t mask);
uint32_t VoiceBarHotkeyAtomicClearBits(VoiceBarHotkeyAtomic *state, uint32_t mask);
void VoiceBarHotkeyAtomicIncrement(VoiceBarHotkeyAtomic *state);
void VoiceBarHotkeyAtomicDecrement(VoiceBarHotkeyAtomic *state);
