// Accessed on the export controller's serial queue.
final class JobGate {
  final class Ticket {
    let id: String
    fileprivate(set) var cancellation: ExportFailure?
    fileprivate var published = false

    fileprivate init(id: String) {
      self.id = id
    }
  }

  private var current: Ticket?

  func start(_ id: String) -> Ticket? {
    guard current == nil else { return nil }
    let ticket = Ticket(id: id)
    current = ticket
    return ticket
  }

  func cancel(_ id: String?, failure: ExportFailure) -> Ticket? {
    guard let ticket = current, id == nil || ticket.id == id,
          !ticket.published, ticket.cancellation == nil else { return nil }
    ticket.cancellation = failure
    return ticket
  }

  func publish(_ ticket: Ticket, rename: () throws -> Void) throws {
    precondition(current === ticket)
    if let failure = ticket.cancellation { throw failure }
    try rename()
    ticket.published = true
  }

  func settle(_ ticket: Ticket, callback: (ExportFailure?) -> Void) {
    guard current === ticket else { return }
    current = nil
    callback(ticket.cancellation)
  }
}
