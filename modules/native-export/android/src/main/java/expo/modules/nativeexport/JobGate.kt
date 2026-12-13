package expo.modules.nativeexport

/** Serializes cancellation acceptance and publication of the output file. */
internal class JobGate {
  class Ticket(val id: String) {
    @Volatile var cancellation: ExportFailure? = null
      internal set
    internal var published = false
  }

  private var current: Ticket? = null

  @Synchronized
  fun start(id: String): Ticket? {
    if (current != null) return null
    return Ticket(id).also { current = it }
  }

  @Synchronized
  fun cancel(id: String?, failure: ExportFailure): Ticket? {
    val ticket = current ?: return null
    if ((id != null && ticket.id != id) || ticket.published || ticket.cancellation != null) return null
    ticket.cancellation = failure
    return ticket
  }

  @Synchronized
  fun publish(ticket: Ticket, rename: () -> Unit) {
    check(current === ticket)
    ticket.cancellation?.let { throw it }
    rename()
    ticket.published = true
  }

  fun settle(ticket: Ticket, callback: (ExportFailure?) -> Unit) {
    val cancellation = synchronized(this) {
      if (current !== ticket) return
      current = null
      ticket.cancellation
    }
    callback(cancellation)
  }
}
