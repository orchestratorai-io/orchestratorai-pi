import Darwin

/// The decoded name of one packed `readdir` record. Darwin's `readdir` hands
/// back records only `d_reclen` bytes long, often far shorter than a full
/// `dirent`, so neither the record nor its 1024-byte `d_name` tuple may be
/// copied by value: the header is read field by field and only the
/// `d_namlen` name bytes are viewed. Every `readdir` consumer decodes names
/// here.
enum DirectoryEntryName: Equatable {
    /// A real entry name: strict UTF-8 with no NUL byte.
    case name(String)
    /// `.` or `..`.
    case dotEntry
    /// The name bytes are not strict UTF-8 or contain NUL.
    case invalidName
    /// `d_reclen` or `d_namlen` does not fit the record.
    case malformedRecord

    init(record: UnsafeRawPointer) {
        func field<Value: BinaryInteger>(_ path: KeyPath<dirent, Value>) -> Int? {
            MemoryLayout<dirent>.offset(of: path).map { Int(record.loadUnaligned(fromByteOffset: $0, as: Value.self)) }
        }
        guard let nameOffset = MemoryLayout<dirent>.offset(of: \dirent.d_name),
              let reclen = field(\dirent.d_reclen), let namlen = field(\dirent.d_namlen),
              reclen >= nameOffset, namlen <= reclen - nameOffset else {
            self = .malformedRecord
            return
        }
        self.init(bytes: UnsafeRawBufferPointer(start: record.advanced(by: nameOffset), count: namlen))
    }

    init<Bytes: Collection>(bytes: Bytes) where Bytes.Element == UInt8 {
        guard !bytes.contains(0), let name = String(bytes: bytes, encoding: .utf8) else {
            self = .invalidName
            return
        }
        self = name == "." || name == ".." ? .dotEntry : .name(name)
    }
}
