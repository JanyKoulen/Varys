# Homebrew formula for Varys, for a tap of its own: `brew install janykoulen/tap/varys`.
#
# It belongs in Formula/varys.rb of a repository named homebrew-tap. For each release, `url`
# names the version's tarball on npm and `sha256` its checksum:
#   curl -fsSL https://registry.npmjs.org/@janykoulen/varys/-/varys-<version>.tgz | shasum -a 256
class Varys < Formula
  desc "Gives your coding agent eyes, ears and a voice"
  homepage "https://github.com/JanyKoulen/Varys"
  url "https://registry.npmjs.org/@janykoulen/varys/-/varys-0.0.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on "node"

  def install
    # No install scripts: the one Varys's packages have, onnxruntime-node's, only downloads
    # NVIDIA GPU libraries on Linux, which Varys never uses.
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")

    # onnxruntime-node ships its native library for every system; keep only this one's.
    os = OS.mac? ? "darwin" : "linux"
    arch = Hardware::CPU.arm? ? "arm64" : "x64"
    binaries = libexec/"lib/node_modules/@janykoulen/varys/node_modules/onnxruntime-node/bin/napi-v6"
    if (binaries/os/arch).directory?
      binaries.children.each { |dir| rm_r dir if dir.basename.to_s != os }
      (binaries/os).children.each { |dir| rm_r dir if dir.basename.to_s != arch }
    end
  end

  def caveats
    <<~EOS
      To finish, run this in a terminal:
        varys setup
      It connects your agents, picks Varys's voice and checks your microphone.
    EOS
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/varys --version").strip
    assert_match "Usage: varys", shell_output("#{bin}/varys --help")
  end
end
