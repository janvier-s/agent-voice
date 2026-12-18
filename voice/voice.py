#!/usr/bin/env python3
"""Control AgentVoice readback across OpenCode, Claude Code, Antigravity, and Codex.

Usage:
  voice.py [on|off|toggle|stop|status|test]
  voice.py voice <edge-tts-voice-name>   (e.g. en-US-AndrewNeural)
  voice.py rate <delta>                  (one of -25% -15% -5% +5% +15% +25% +32% +50% +64% +75% +100% +153%)
  voice.py mute-bg <on|off>              (mute background workers/automations)
"""
import sys
import pathlib

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import player
import store


def main():
    args = sys.argv[1:]
    cmd = args[0].lower() if args else "toggle"
    state = store.load_state()

    if cmd == "on":
        state = store.update_state({"enabled": True})
        print(f"Voice output is now ON ({state['voice']} @ {state['rate']})")
    elif cmd == "off":
        state = store.update_state({"enabled": False})
        player.stop_previous()
        print("Voice output is now OFF")
    elif cmd == "toggle":
        state = store.toggle_state("enabled")
        if not state["enabled"]:
            player.stop_previous()
        print(
            f"Voice output is now {'ON' if state['enabled'] else 'OFF'} "
            f"({state['voice']} @ {state['rate']})"
        )
    elif cmd == "stop":
        player.stop_previous()
        print("Stopped current voice playback.")
    elif cmd == "voice" and len(args) >= 2:
        state = store.update_state({"voice": args[1]})
        print(f"Voice set to {state['voice']}")
    elif cmd == "rate" and len(args) >= 2:
        if args[1] not in store.ALLOWED_RATES:
            print(f"Rate must be one of: {', '.join(store.ALLOWED_RATES)}")
            sys.exit(1)
        state = store.update_state({"rate": args[1]})
        print(f"Speech rate set to {state['rate']}")
    elif cmd == "volume" and len(args) >= 2:
        try:
            vol = max(0, min(100, int(round(float(args[1].rstrip("%"))))))
        except ValueError:
            print("Volume must be a number from 0 to 100.")
            sys.exit(1)
        state = store.update_state({"volume": vol})
        print(f"Volume set to {vol}%")
    elif cmd == "mute-bg" and len(args) >= 2:
        val = args[1].lower() in ("on", "true", "1", "yes")
        state = store.update_state({"mute_background": val})
        print(f"Mute background workers/automations: {'ON' if val else 'OFF'}")
    elif cmd == "test":
        ffp = player.find_ffplay()
        if not ffp:
            print("ERROR: ffplay not found on PATH.")
            sys.exit(1)
        player.spawn_worker(
            "Andrew voice online. Orca readback is ready.",
            source="test",
        )
        print(f"Playing test line with {state['voice']} @ {state['rate']} via {ffp}")
    elif cmd == "status":
        ffp = player.find_ffplay()
        print(
            f"Voice output: {'ON' if state.get('enabled') else 'OFF'} | "
            f"voice={state.get('voice')} | rate={state.get('rate')} | volume={state.get('volume', 100)}% | "
            f"mute_bg={'ON' if state.get('mute_background', True) else 'OFF'} | "
            f"ffplay={'OK' if ffp else 'MISSING'}"
        )
    else:
        print(
            "Usage: voice.py [on|off|toggle|stop|status|test|voice <name>|rate <delta>|volume <0-100>|mute-bg <on|off>]"
        )


if __name__ == "__main__":
    main()
