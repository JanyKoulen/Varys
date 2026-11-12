#!/usr/bin/env python3
"""A microphone and speaker for Varys on a small Linux board, such as a Raspberry Pi.

It pairs once with a code from `varys pair`, then streams what the microphone hears to Varys
and plays what Varys says, as plain 16 kHz audio over the device socket. No browser and no
WebRTC. Recording and playing use ALSA's arecord and aplay. See docs/devices.md.

    pip install websockets
    python3 plain-device.py --server wss://192.168.1.50:8443/ws/sensor --code <code> --name Kitchen

Later starts need only --server. The device token and the certificate's fingerprint are kept in
~/.varys-device.json; delete it to pair again.
"""

import argparse
import asyncio
import hashlib
import json
import os
import ssl
import sys

from websockets.asyncio.client import connect

RATE = 16000
CHUNK = RATE // 50 * 2  # 20 ms of PCM16 mono
KIND_FRAME, KIND_AUDIO = 1, 2
STATE = os.path.expanduser("~/.varys-device.json")


def load_state():
    try:
        with open(STATE) as file:
            return json.load(file)
    except FileNotFoundError:
        return {}


def save_state(state):
    with open(os.open(STATE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as file:
        json.dump(state, file)


def fingerprint_of(websocket):
    """The SHA-256 fingerprint of Varys's certificate, as `varys pair` prints it."""
    der = websocket.transport.get_extra_info("ssl_object").getpeercert(binary_form=True)
    digest = hashlib.sha256(der).hexdigest().upper()
    return ":".join(digest[i : i + 2] for i in range(0, len(digest), 2))


async def run(args):
    state = load_state()
    # Varys's certificate is its own, not from an authority: instead of checking it against
    # one, the device pins its fingerprint, from `varys pair` or from the first connection.
    context = ssl.create_default_context()
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    async with connect(args.server, ssl=context, max_size=2**20) as websocket:
        expected = args.fingerprint or state.get("fingerprint")
        actual = fingerprint_of(websocket)
        if expected and expected.upper() != actual:
            sys.exit(f"Varys's certificate is not the one expected ({actual}); not connecting.")

        if "deviceToken" in state:
            await websocket.send(json.dumps({"type": "hello", "deviceToken": state["deviceToken"]}))
        elif args.code:
            await websocket.send(json.dumps({"type": "pair", "pairingToken": args.code, "name": args.name}))
        else:
            sys.exit("Not paired yet: run `varys pair` on the Varys computer and pass --code.")
        answer = json.loads(await websocket.recv())
        if answer["type"] == "rejected":
            sys.exit(f"Varys said no: {answer['reason']}")
        if answer["type"] == "paired":
            save_state({"deviceToken": answer["deviceToken"], "fingerprint": actual})
        print(f"Connected to Varys as {answer['name']}")

        await websocket.send(json.dumps({"type": "status", "camera": False, "microphone": True}))
        await websocket.send(json.dumps({"type": "audio", "sampleRate": RATE, "speaker": True}))

        pcm = ["-q", "-t", "raw", "-f", "S16_LE", "-r", str(RATE), "-c", "1"]
        recorder = await asyncio.create_subprocess_exec(
            "arecord", *pcm, "-D", args.mic, stdout=asyncio.subprocess.PIPE
        )
        player = await asyncio.create_subprocess_exec(
            "aplay", *pcm, "-D", args.speaker, stdin=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def listen():
            while chunk := await recorder.stdout.readexactly(CHUNK):
                await websocket.send(bytes([KIND_AUDIO]) + chunk)

        async def speak():
            async for message in websocket:
                if isinstance(message, bytes) and message[:1] == bytes([KIND_AUDIO]):
                    player.stdin.write(message[1:])
                    await player.stdin.drain()
                elif isinstance(message, str) and json.loads(message)["type"] == "revoked":
                    os.remove(STATE)
                    sys.exit("Removed from Varys.")

        try:
            await asyncio.gather(listen(), speak())
        finally:
            recorder.kill()
            player.kill()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--server", required=True, help="wss://<Varys computer>:8443/ws/sensor")
    parser.add_argument("--code", help="the pairing code from `varys pair`, the first time")
    parser.add_argument("--name", default="Small board", help="how Varys names this device")
    parser.add_argument("--fingerprint", help="the certificate fingerprint `varys pair` prints")
    parser.add_argument("--mic", default="default", help="ALSA device to record from")
    parser.add_argument("--speaker", default="default", help="ALSA device to play on")
    asyncio.run(run(parser.parse_args()))


if __name__ == "__main__":
    main()
