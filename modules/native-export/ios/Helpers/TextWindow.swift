struct TextWindow {
  let start: Double
  let end: Double

  func contains(_ timeUs: Int64) -> Bool {
    let seconds = Double(timeUs) / 1_000_000
    return start <= seconds && seconds < end
  }
}
