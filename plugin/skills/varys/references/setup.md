# Setting up Varys

When the user asks for help setting Varys up ("help me set up Varys", "add my phone", "use the
kitchen speaker"), work through what they ask for, one step at a time, and run `varys doctor`
at the end. It changes nothing, and each `!` line it prints comes with the fix.

1. **First install.** If `varys` isn't installed yet, run
   `curl -fsSL https://janykoulen.github.io/Varys/install.sh | sh` (on Windows, in PowerShell,
   `irm https://janykoulen.github.io/Varys/install.ps1 | iex`), or `./install.sh` in a clone.
   Then `varys setup` (`--local` for voices that run on the computer, without an OpenAI key).
   Run by you, without a terminal, setup asks nothing. Setup is safe to run again: it keeps the
   config, routines and profile. Tell the user to restart open Claude Code sessions (quit and
   reopen the desktop app) so they load the plugin. docs/guide.md in the Varys folder has the
   whole install, including what only the user can do.
2. **Devices.** A phone is added from the console (Add a phone, then scan the QR code on the
   same Wi-Fi). Cast speakers (a Google Home, a Nest speaker) on the network are found by
   themselves and offered by their Google Home name, but used only once picked; while one
   plays music for someone else, Varys speaks elsewhere so the music isn't cut off. The
   computer is one microphone and speaker, "Mac speakers and mic" or "Computer speakers and
   mic": whatever the computer's sound settings use, so headphones, AirPods or a Bluetooth
   speaker are picked there, not in Varys. Two that share a name are numbered ("Kitchen
   speaker 2").
   `varys use` lists which microphone, camera and speaker Varys uses, and what else is on;
   `varys use <mic|camera|speaker> <device> [--place <place>]` picks one by its name, and `auto` lets
   Varys pick one that is on. On macOS, the user should choose Allow when asked whether node may
   accept incoming network connections, or phones get no audio. When a page says the connection
   isn't secure, `varys trust` trusts Varys's certificate on the computer (it asks the user first)
   and prints the steps that trust it on a phone; it only vouches for the local network. A device without a browser (a
   Raspberry Pi, a small board with a microphone) pairs with a code from `varys pair`;
   docs/devices.md in the Varys folder says how it connects, and has an example. A camera on
   the network, a USB camera on a computer without a screen, an Amazon Echo, or anything a
   program can record or play is added with `varys devices add`, and a running Varys uses it at
   once: [devices.md](devices.md) walks through each kind and make. Ask the user for a camera's
   address rather than guessing it.
3. **Places.** Everything is one place, `home`, by default; don't add places unless the user
   wants a separate area with its own devices and routines. A place is an entry under
   `"places"` in `~/.varys/config.json`, for example
   `"places": { "desk": { "devices": ["This computer"] }, "garage": { "devices": ["Garage phone"] } }`.
   Read the file first and keep everything else in it. `devices` names devices as the console
   shows them; `"all"` means every device. A place can also pick `microphone`, `camera` and
   `speaker`, and limit `folders` to project folders sessions started from there may reach.
   Restart Varys after changing places, and give routines that belong to one place a
   `place:` line.
4. **Routines.** See [routines.md](routines.md). Setup writes the starter routines the user picks.
5. **Voice and face.** Once Varys runs, have it learn the user's voice and face: call `learn`
   with `voice`, then with `face` (Varys tells the user what to do), or have the user run
   `varys learn` in a terminal. Setup in a terminal ends with this step.
6. **Check.** `varys doctor` while Varys runs also checks each place's devices, today's audio
   and that open sessions can take the user's words.

Don't put the user's keys in files other than `~/.varys/config.json`, and don't print them.
